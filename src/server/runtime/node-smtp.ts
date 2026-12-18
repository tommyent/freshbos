/**
 * Node.js TCP/TLS socket adapter in the shape of Cloudflare's `connect()` from `cloudflare:sockets`,
 * used by `email-service.ts` for SMTP (port 465 implicit TLS and port 587 STARTTLS) on Node/Docker.
 */
import net from "node:net";
import tls from "node:tls";
import type { SmtpConnector, SmtpSocket } from "../services/email-service";

export type NodeSmtpTlsOptions = Pick<tls.ConnectionOptions, "ca" | "rejectUnauthorized">;

function wrapSocket(
  rawSocket: net.Socket,
  defaultHostname: string,
  tlsOptions: NodeSmtpTlsOptions,
  readyEvent: "connect" | "secureConnect",
): SmtpSocket {
  let activeSocket: net.Socket = rawSocket;
  let upgraded = false;
  let streamClosed = false;

  let resolveOpened!: () => void;
  let rejectOpened!: (err: unknown) => void;
  const opened = new Promise<void>((resolve, reject) => {
    resolveOpened = resolve;
    rejectOpened = reject;
  });
  // Prevent unhandled rejection if caller doesn't await `opened` (e.g. after STARTTLS upgrade).
  opened.catch(() => undefined);

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  let openedSettled = false;
  const onReady = () => {
    if (openedSettled) return;
    openedSettled = true;
    resolveOpened();
  };
  const onEarlyError = (err: Error) => {
    if (!openedSettled) {
      openedSettled = true;
      rejectOpened(err);
    }
  };
  const onSocketClose = () => {
    if (!openedSettled) {
      openedSettled = true;
      rejectOpened(new Error("SMTP socket closed before connecting"));
    }
    resolveClosed();
  };

  rawSocket.once(readyEvent, onReady);
  rawSocket.once("error", onEarlyError);
  rawSocket.once("close", onSocketClose);

  let dataListener: ((chunk: Buffer) => void) | null = null;
  let endListener: (() => void) | null = null;
  let errorListener: ((err: Error) => void) | null = null;
  let closeListener: (() => void) | null = null;

  const detachStreamListeners = () => {
    if (dataListener) {
      rawSocket.off("data", dataListener);
      dataListener = null;
    }
    if (endListener) {
      rawSocket.off("end", endListener);
      endListener = null;
    }
    if (errorListener) {
      rawSocket.off("error", errorListener);
      errorListener = null;
    }
    if (closeListener) {
      rawSocket.off("close", closeListener);
      closeListener = null;
    }
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      dataListener = (chunk: Buffer) => {
        if (streamClosed || upgraded) return;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      };
      endListener = () => {
        if (streamClosed || upgraded) return;
        streamClosed = true;
        controller.close();
      };
      errorListener = (err: Error) => {
        if (streamClosed || upgraded) return;
        streamClosed = true;
        controller.error(err);
      };
      closeListener = () => {
        if (streamClosed || upgraded) return;
        streamClosed = true;
        controller.close();
      };
      rawSocket.on("data", dataListener);
      rawSocket.once("end", endListener);
      rawSocket.once("error", errorListener);
      rawSocket.once("close", closeListener);
    },
    cancel() {
      streamClosed = true;
      detachStreamListeners();
    },
  });

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        if (upgraded) {
          reject(new Error("Socket was upgraded to TLS"));
          return;
        }
        const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        const onWriteError = (err: Error) => reject(err);
        rawSocket.once("error", onWriteError);
        const ok = rawSocket.write(buf, (err) => {
          rawSocket.off("error", onWriteError);
          if (err) reject(err);
        });
        if (ok) {
          rawSocket.off("error", onWriteError);
          resolve();
        } else {
          rawSocket.once("drain", () => {
            rawSocket.off("error", onWriteError);
            resolve();
          });
        }
      });
    },
    close() {
      if (!upgraded && !rawSocket.destroyed) rawSocket.end();
    },
    abort() {
      if (!upgraded && !rawSocket.destroyed) rawSocket.destroy();
    },
  });

  return {
    readable,
    writable,
    opened,
    closed,
    async close() {
      if (!activeSocket.destroyed) activeSocket.destroy();
    },
    startTls(options) {
      upgraded = true;
      rawSocket.pause();
      detachStreamListeners();
      rawSocket.off("error", onEarlyError);
      rawSocket.off("close", onSocketClose);
      const servername = options?.expectedServerHostname ?? defaultHostname;
      const tlsSocket = tls.connect({
        socket: rawSocket,
        ...(net.isIP(servername) === 0 ? { servername } : {}),
        rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
        ...(tlsOptions.ca !== undefined ? { ca: tlsOptions.ca } : {}),
      });
      activeSocket = tlsSocket;
      return wrapSocket(tlsSocket, servername, tlsOptions, "secureConnect");
    },
  };
}

export type NodeTcpFactory = (opts: {
  host: string;
  port: number;
  allowHalfOpen: boolean;
}) => net.Socket;

/** Creates an `SmtpConnector` backed by Node's built-in `net` and `tls` modules. */
export function createNodeSmtpConnector(
  tlsOptions: NodeSmtpTlsOptions = {},
  connectTcp?: NodeTcpFactory,
): SmtpConnector {
  return (address, options) => {
    const sni = net.isIP(address.hostname) === 0 ? { servername: address.hostname } : {};
    if (options.secureTransport === "on") {
      const tlsSocket = connectTcp
        ? tls.connect({
            socket: connectTcp({
              host: address.hostname,
              port: address.port,
              allowHalfOpen: options.allowHalfOpen,
            }),
            ...sni,
            rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
            ...(tlsOptions.ca !== undefined ? { ca: tlsOptions.ca } : {}),
          })
        : tls.connect({
            host: address.hostname,
            port: address.port,
            ...sni,
            rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
            ...(tlsOptions.ca !== undefined ? { ca: tlsOptions.ca } : {}),
          });
      return wrapSocket(tlsSocket, address.hostname, tlsOptions, "secureConnect");
    }
    const tcpSocket = connectTcp
      ? connectTcp({
          host: address.hostname,
          port: address.port,
          allowHalfOpen: options.allowHalfOpen,
        })
      : net.createConnection({
          host: address.hostname,
          port: address.port,
          allowHalfOpen: options.allowHalfOpen,
        });
    return wrapSocket(tcpSocket, address.hostname, tlsOptions, "connect");
  };
}
