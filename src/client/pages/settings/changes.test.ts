import { describe, expect, it } from "vite-plus/test";
import { settingsToSave } from "./changes";

const emails = {
  provider: "smtp",
  smtpHost: "mail.example.com",
  smtpPort: "587",
  smtpUser: "books",
  smtpPass: "",
  smtpPassSet: true,
  smtpFrom: "books@example.com",
  apiKey: "",
  apiKeySet: false,
  emailSignature: "Thanks",
  templates: {
    statement: { subject: "Statement", body: "Old", signature: "", replyTo: "" },
    refund: { subject: "Refund", body: "Old", signature: "", replyTo: "" },
  },
};

describe("settingsToSave", () => {
  it("sends only what was changed, so an untouched secret is left as it is", () => {
    expect(settingsToSave(emails, { ...emails, emailSignature: "Regards" })).toEqual({
      emailSignature: "Regards",
    });
    expect(settingsToSave(emails, { ...emails })).toEqual({});
  });

  it("clears a secret only when Remove was clicked", () => {
    expect(settingsToSave(emails, { ...emails, smtpPass: null })).toEqual({ smtpPass: null });
  });

  it("sends a new secret with the account it was typed for", () => {
    expect(settingsToSave(emails, { ...emails, smtpPass: "new" })).toEqual({
      smtpPass: "new",
      provider: "smtp",
      smtpHost: "mail.example.com",
      smtpPort: "587",
      smtpUser: "books",
    });
    const payments = {
      paypalClientId: "id",
      paypalSandbox: true,
      paypalClientSecret: "",
      stripe: true,
    };
    expect(settingsToSave(payments, { ...payments, paypalClientSecret: "new" })).toEqual({
      paypalClientSecret: "new",
      paypalClientId: "id",
      paypalSandbox: true,
    });
  });

  it("sends only the email templates that were edited", () => {
    const refund = { ...emails.templates.refund, body: "New" };
    const form = { ...emails, templates: { ...emails.templates, refund } };
    expect(settingsToSave(emails, form)).toEqual({ templates: { refund } });
  });

  it("sends the email setup on the page when an owner is asked to confirm it", () => {
    expect(settingsToSave(emails, emails, { confirmSending: true })).toEqual({
      provider: "smtp",
      smtpHost: "mail.example.com",
      smtpPort: "587",
      smtpUser: "books",
      smtpFrom: "books@example.com",
    });
  });

  it("saves the browser's time zone when the business has none", () => {
    const business = { name: "Acme Inc.", timezone: "Europe/London", timezoneSet: false };
    expect(settingsToSave(business, { ...business, name: "Acme" })).toEqual({
      name: "Acme",
      timezone: "Europe/London",
      timezoneIfUnset: true,
    });
    expect(settingsToSave(business, { ...business, timezone: "UTC" })).toEqual({ timezone: "UTC" });
    const saved = { ...business, timezoneSet: true };
    expect(settingsToSave(saved, { ...saved, name: "Acme" })).toEqual({ name: "Acme" });
  });

  it("leaves the logo and banner out: they were saved when they were uploaded", () => {
    const brand = { logoId: "", logoUrl: "", bannerUrl: "", showLogo: false };
    const form = { logoId: "f1", logoUrl: "/f1", bannerUrl: "/f2", showLogo: true };
    expect(settingsToSave(brand, form)).toEqual({ showLogo: true });
  });
});
