import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  configureEmailRuntime,
  configureSmtpConnector,
  createEmailTransport,
} from "../services/email-service";
import { createNodeSmtpConnector } from "./node-smtp";
import type { NodeTcpFactory } from "./node-smtp";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  configureSmtpConnector(null);
  configureEmailRuntime({ runtime: "worker" });
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

function generateSelfSignedCert(): { key: string; cert: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "freshbos-smtp-tls-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=smtp.example.com",
      "-addext",
      "subjectAltName=DNS:smtp.example.com",
    ],
    { stdio: "ignore" },
  );
  return {
    key: readFileSync(keyPath, "utf-8"),
    cert: readFileSync(certPath, "utf-8"),
  };
}

/**
 * Two connected in-memory Duplex streams (like socketpair(2)) so Node's real `tls.connect` and
 * `tls.TLSSocket` handshake can be unit-tested without opening any network port.
 */
function createSocketPair(): [net.Socket, net.Socket] {
  const pair: { a?: Duplex; b?: Duplex } = {};
  const a = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      pair.b!.push(chunk);
      cb();
    },
    final(cb) {
      pair.b!.push(null);
      cb();
    },
  });
  const b = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      pair.a!.push(chunk);
      cb();
    },
    final(cb) {
      pair.a!.push(null);
      cb();
    },
  });
  pair.a = a;
  pair.b = b;
  // Match net.Socket behavior: emit "connect" asynchronously on the client side.
  queueMicrotask(() => a.emit("connect"));
  return [a as unknown as net.Socket, b as unknown as net.Socket];
}

function attachSmtpSession(
  socket: net.Socket,
  opts: {
    starttls?: { key: string; cert: string };
    log: string[];
    data: string[];
    alreadyTls?: boolean;
  },
) {
  let pending = "";
  let inData = false;
  const reply = (line: string) => socket.write(`${line}\r\n`);
  if (!opts.alreadyTls) reply("220 smtp.example.com ESMTP");

  const onData = (chunk: Buffer) => {
    pending += chunk.toString("utf-8");
    let idx: number;
    while ((idx = pending.indexOf("\r\n")) >= 0) {
      const line = pending.slice(0, idx);
      pending = pending.slice(idx + 2);
      if (inData) {
        if (line === ".") {
          inData = false;
          reply("250 2.0.0 queued");
        } else {
          opts.data.push(line);
        }
        continue;
      }
      opts.log.push(line);
      if (line.startsWith("EHLO")) {
        reply(
          `250-smtp.example.com${opts.starttls && !opts.alreadyTls ? "\r\n250-STARTTLS" : ""}\r\n250 AUTH PLAIN LOGIN`,
        );
      } else if (line === "STARTTLS" && opts.starttls && !opts.alreadyTls) {
        socket.off("data", onData);
        reply("220 Ready to start TLS");
        opts.log.push("<tls>");
        const tlsSocket = new tls.TLSSocket(socket, {
          isServer: true,
          key: opts.starttls.key,
          cert: opts.starttls.cert,
        });
        attachSmtpSession(tlsSocket, { ...opts, alreadyTls: true });
        return;
      } else if (line.startsWith("AUTH PLAIN")) {
        reply("235 Authenticated");
      } else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) {
        reply("250 OK");
      } else if (line === "DATA") {
        inData = true;
        reply("354 End data with <CR><LF>.<CR><LF>");
      } else if (line === "QUIT") {
        reply("221 Bye");
        socket.end();
      }
    }
  };
  socket.on("data", onData);
}

function makeInMemoryTcpServer(opts: {
  starttls?: { key: string; cert: string };
  implicitTls?: { key: string; cert: string };
}) {
  const log: string[] = [];
  const data: string[] = [];
  const connectTcp: NodeTcpFactory = () => {
    const [client, server] = createSocketPair();
    if (opts.implicitTls) {
      const serverTls = new tls.TLSSocket(server, {
        isServer: true,
        key: opts.implicitTls.key,
        cert: opts.implicitTls.cert,
      });
      attachSmtpSession(serverTls, { log, data, alreadyTls: false });
    } else {
      attachSmtpSession(server, { starttls: opts.starttls, log, data });
    }
    return client;
  };
  return { connectTcp, log, data };
}

const baseMessage = {
  from: "billing@example.com",
  fromName: "Acme Inc.",
  to: ["jane@example.com"],
  cc: [],
  subject: "Invoice #1",
  body: "Hello from Node SMTP",
};

describe("Node SMTP socket adapter (net/tls)", () => {
  it("upgrades a TCP connection with STARTTLS and delivers mail", async () => {
    const creds = generateSelfSignedCert();
    const server = makeInMemoryTcpServer({ starttls: creds });
    configureEmailRuntime({ runtime: "node" });
    configureSmtpConnector(createNodeSmtpConnector({ ca: creds.cert }, server.connectTcp));

    const result = await createEmailTransport({
      provider: "smtp",
      apiKey: null,
      host: "smtp.example.com",
      port: 587,
      secure: false,
      user: "mailer",
      pass: "secret",
      from: "billing@example.com",
      fromName: "Acme Inc.",
      allowInsecure: false,
    })!.send(baseMessage);

    expect(result.response).toContain("queued");
    const tlsAt = server.log.indexOf("<tls>");
    const authAt = server.log.findIndex((line) => line.startsWith("AUTH PLAIN"));
    expect(tlsAt).toBeGreaterThan(-1);
    expect(authAt).toBeGreaterThan(tlsAt);
    expect(server.log).toContain("RCPT TO:<jane@example.com>");
  });

  it("delivers mail over implicit TLS (port 465 mode)", async () => {
    const creds = generateSelfSignedCert();
    const server = makeInMemoryTcpServer({ implicitTls: creds });
    configureEmailRuntime({ runtime: "node" });
    configureSmtpConnector(createNodeSmtpConnector({ ca: creds.cert }, server.connectTcp));

    const result = await createEmailTransport({
      provider: "smtp",
      apiKey: null,
      host: "smtp.example.com",
      port: 465,
      secure: true,
      user: "mailer",
      pass: "secret",
      from: "billing@example.com",
      fromName: "Acme Inc.",
      allowInsecure: false,
    })!.send(baseMessage);

    expect(result.response).toContain("queued");
    expect(server.log.some((line) => line.startsWith("AUTH PLAIN"))).toBe(true);
  });

  it("rejects untrusted certificates by default", async () => {
    const creds = generateSelfSignedCert();
    const server = makeInMemoryTcpServer({ implicitTls: creds });
    configureEmailRuntime({ runtime: "node" });
    // No custom CA passed: default rejectUnauthorized: true must reject the self-signed cert.
    configureSmtpConnector(createNodeSmtpConnector({}, server.connectTcp));

    await expect(
      createEmailTransport({
        provider: "smtp",
        apiKey: null,
        host: "smtp.example.com",
        port: 465,
        secure: true,
        user: "mailer",
        pass: "secret",
        from: "billing@example.com",
        fromName: "Acme Inc.",
        allowInsecure: false,
      })!.send(baseMessage),
    ).rejects.toThrow(/self-signed|unable to verify/i);
  });

  it("refuses to send credentials or mail when a remote server omits STARTTLS", async () => {
    const server = makeInMemoryTcpServer({});
    configureEmailRuntime({ runtime: "node" });
    configureSmtpConnector(createNodeSmtpConnector({}, server.connectTcp));

    await expect(
      createEmailTransport({
        provider: "smtp",
        apiKey: null,
        host: "smtp.example.com",
        port: 587,
        secure: false,
        user: "mailer",
        pass: "secret",
        from: "billing@example.com",
        fromName: "Acme Inc.",
        allowInsecure: false,
      })!.send(baseMessage),
    ).rejects.toThrow(/does not offer STARTTLS/i);

    expect(server.log.some((line) => line.startsWith("AUTH"))).toBe(false);
    expect(server.log.some((line) => line.startsWith("MAIL FROM"))).toBe(false);
  });
});
