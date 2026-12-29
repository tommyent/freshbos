/**
 * "Recurring Template Settings" in the invoice editor's settings panel: how often, how many, the
 * payment terms and what happens to each invoice. With `onToggle` it starts with FreshBooks' "Make
 * Recurring" switch (a new invoice), and shows the rest only when it's on.
 */
import { useId } from "react";
import { Link } from "@tanstack/react-router";
import { Toggle } from "../../components/inputs";
import {
  clientEmailContacts,
  hasAddress,
  toggleAddress,
} from "../../components/kit/SendEmailModal";
import { useResource } from "../../lib/api";
import { useCanRequest } from "../../lib/can";
import { RecurringScheduleFields } from "../recurring-schedule";
import { SavedCardBar, savedMethodWords, useSavedMethodKind } from "../saved-card";
import type { TemplateSettingsValues } from "./recurring-template";
import { DecimalInput } from "../../components/decimal-input";
import { templateEmailAddresses } from "../../../shared/template-recipients";

export function RecurringTemplateSettings({
  value,
  onChange,
  enabled = true,
  onToggle,
  showStatus = false,
  clientSourceId,
  clientChanged = false,
  templateSourceId,
  onlinePaymentsEnabled = true,
  recipientsNotOnClient = [],
}: {
  value: TemplateSettingsValues;
  onChange: (v: TemplateSettingsValues) => void;
  enabled?: boolean;
  onToggle?: (on: boolean) => void;
  showStatus?: boolean;
  /** The client picked in the editor: its contacts are offered as recipients. */
  clientSourceId?: string;
  /** The client was changed in the editor: its own To and Cc were cleared. */
  clientChanged?: boolean;
  /** A saved template: links to the invoices it made. */
  templateSourceId?: string;
  /** The editor's "Online Payments" setting: AutoPay charges online, so it needs it on. */
  onlinePaymentsEnabled?: boolean;
  /** The saved template's own To and Cc that aren't its client's (the API's `recipientsNotOnClient`). */
  recipientsNotOnClient?: string[];
}) {
  const id = useId();
  const canAutoBill = useCanRequest()("POST", "/api/invoices/_/autopay");
  const client = useResource<Record<string, unknown>>("clients", clientSourceId);
  // "saved bank account" when the client's method is one (#363).
  const savedKind = useSavedMethodKind(clientSourceId);
  const contacts = clientEmailContacts(client.data?.data);
  const setEmail = (patch: Partial<TemplateSettingsValues["email"]>) =>
    onChange({ ...value, email: { ...value.email, ...patch } });
  const setUnbilled = (patch: Partial<TemplateSettingsValues["unbilled"]>) =>
    onChange({ ...value, unbilled: { ...value.unbilled, ...patch } });
  // The To list the checkboxes work on: the saved one, else the client's email (the default).
  const toList = value.email.to || contacts[0]?.email || "";
  // Saved addresses that aren't the client's, still in To or Cc (#1499): a notice, not a block.
  const inForm = new Set(templateEmailAddresses(value.email).map((a) => a.toLowerCase()));
  const notOnClient = clientChanged
    ? []
    : recipientsNotOnClient.filter((a) => inForm.has(a.toLowerCase()));
  const organization = String(client.data?.data?.organization ?? "").trim();
  const clientsAddresses = organization ? `${organization}'s addresses` : "the client's addresses";
  const set = <K extends keyof TemplateSettingsValues>(k: K, v: TemplateSettingsValues[K]) =>
    onChange({ ...value, [k]: v });
  const label = { display: "flex", gap: 8, alignItems: "center", fontWeight: 400 } as const;
  return (
    <div
      style={{
        padding: "14px 18px",
        borderBottom: "1px solid var(--border-subtle)",
        display: "grid",
        gap: 12,
        fontSize: 13,
      }}
    >
      {onToggle ? (
        <Toggle
          checked={enabled}
          onChange={onToggle}
          label={<span style={{ fontWeight: 600 }}>Make Recurring</span>}
        />
      ) : null}
      {enabled ? (
        <>
          <RecurringScheduleFields
            value={value.schedule}
            onChange={(s) => set("schedule", s)}
            noun="invoice"
            allowUntil={false}
          />
          <div className="field">
            <label htmlFor={`${id}-due`}>Payment due (days after issue)</label>
            <DecimalInput
              id={`${id}-due`}
              className="input"
              maxDecimals={0}
              maxIntegerDigits={3}
              value={value.dueOffsetDays}
              onValueChange={(_, text) => set("dueOffsetDays", text)}
            />
          </div>
          <div
            role="radiogroup"
            aria-label="When an invoice is created"
            style={{ display: "grid", gap: 6 }}
          >
            <span style={{ fontWeight: 600 }}>When an invoice is created</span>
            <label style={label}>
              <input
                type="radio"
                name={`${id}-send`}
                checked={value.sendEmail}
                onChange={() => set("sendEmail", true)}
              />
              Email it to the client automatically
            </label>
            <label style={label}>
              <input
                type="radio"
                name={`${id}-send`}
                checked={!value.sendEmail}
                onChange={() => set("sendEmail", false)}
              />
              Save it as a draft for me to review and send
            </label>
            <label style={label}>
              <input
                type="checkbox"
                checked={value.sendEmail && value.includePdf}
                disabled={!value.sendEmail}
                onChange={(e) => set("includePdf", e.target.checked)}
              />
              Attach the invoice PDF to the email
            </label>
            <label style={label}>
              <input
                type="checkbox"
                checked={onlinePaymentsEnabled && value.autoBill}
                disabled={!onlinePaymentsEnabled || !canAutoBill}
                onChange={(e) => set("autoBill", e.target.checked)}
              />
              Charge the client's {savedMethodWords(savedKind)} automatically
            </label>
            {onlinePaymentsEnabled && value.autoBill && clientSourceId ? (
              // The cards on file, which one this template charges (#1252), and Request card
              // details when there's none yet.
              <SavedCardBar
                clientSourceId={clientSourceId}
                forAutoPay
                chosenMethodId={value.savedPaymentMethodId}
                onChooseMethod={canAutoBill ? (id) => set("savedPaymentMethodId", id) : undefined}
              />
            ) : null}
            {!onlinePaymentsEnabled ? (
              <div className="muted" style={{ fontSize: 12 }}>
                Turn on Online Payments to charge the client's {savedMethodWords(savedKind)}{" "}
                automatically.
              </div>
            ) : !canAutoBill ? (
              <div className="muted" style={{ fontSize: 12 }}>
                Only owners and admins can manage automatic card billing.
              </div>
            ) : null}
          </div>
          {value.sendEmail ? (
            <fieldset style={{ border: "none", padding: 0, margin: 0, display: "grid", gap: 8 }}>
              <legend style={{ fontWeight: 600, marginBottom: 6 }}>Email to the client</legend>
              {clientChanged ? (
                <div role="status" className="muted" style={{ fontSize: 12 }}>
                  The client changed, so To and Cc were cleared. Check that the subject and message
                  suit the new client.
                </div>
              ) : null}
              {notOnClient.length ? (
                <div role="status" className="notice warn" style={{ fontSize: 12 }}>
                  {notOnClient.join(", ")} {notOnClient.length === 1 ? "isn't" : "aren't"} one of{" "}
                  {clientsAddresses}, but this template's invoices are emailed to{" "}
                  {notOnClient.length === 1 ? "it" : "them"}. Remove{" "}
                  {notOnClient.length === 1 ? "it" : "them"} from To or Cc if that's a mistake.
                </div>
              ) : null}
              {contacts.length > 1 ? (
                <div style={{ display: "grid", gap: 4 }}>
                  {contacts.map((c) => (
                    <div key={c.email} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {c.name || c.email}
                      </span>
                      <label style={label}>
                        <input
                          type="checkbox"
                          aria-label={`Send to ${c.email}`}
                          checked={hasAddress(toList, c.email)}
                          onChange={(e) =>
                            setEmail({
                              to: toggleAddress(toList, c.email, e.target.checked),
                              ...(e.target.checked
                                ? { cc: toggleAddress(value.email.cc, c.email, false) }
                                : {}),
                            })
                          }
                        />
                        To
                      </label>
                      <label style={label}>
                        <input
                          type="checkbox"
                          aria-label={`Cc ${c.email}`}
                          checked={hasAddress(value.email.cc, c.email)}
                          onChange={(e) =>
                            setEmail({
                              cc: toggleAddress(value.email.cc, c.email, e.target.checked),
                              ...(e.target.checked
                                ? { to: toggleAddress(toList, c.email, false) }
                                : {}),
                            })
                          }
                        />
                        Cc
                      </label>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="field">
                <label htmlFor={`${id}-to`}>To</label>
                <input
                  id={`${id}-to`}
                  className="input"
                  placeholder={contacts[0]?.email ?? "The client's email"}
                  value={value.email.to}
                  onChange={(e) => setEmail({ to: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor={`${id}-cc`}>Cc</label>
                <input
                  id={`${id}-cc`}
                  className="input"
                  placeholder="accounting@example.com"
                  value={value.email.cc}
                  onChange={(e) => setEmail({ cc: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor={`${id}-subject`}>Subject</label>
                <input
                  id={`${id}-subject`}
                  className="input"
                  placeholder="Default (Settings → Email)"
                  value={value.email.subject}
                  onChange={(e) => setEmail({ subject: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor={`${id}-message`}>Message</label>
                <textarea
                  id={`${id}-message`}
                  className="input"
                  rows={4}
                  placeholder="The invoice email's message (Settings → Email)"
                  value={value.email.message}
                  onChange={(e) => setEmail({ message: e.target.value })}
                />
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Leave a field empty to use the default. The pay link is added to the message.
              </div>
            </fieldset>
          ) : null}
          <fieldset style={{ border: "none", padding: 0, margin: 0, display: "grid", gap: 6 }}>
            <legend style={{ fontWeight: 600, marginBottom: 6 }}>Unbilled time and expenses</legend>
            <label style={label}>
              <input
                type="checkbox"
                checked={value.unbilled.time}
                onChange={(e) => setUnbilled({ time: e.target.checked })}
              />
              Add the client's unbilled time
            </label>
            {value.unbilled.time ? (
              <select
                className="select"
                aria-label="Time entry format"
                value={value.unbilled.format}
                onChange={(e) =>
                  setUnbilled({
                    format: e.target.value as TemplateSettingsValues["unbilled"]["format"],
                  })
                }
              >
                <option value="detailed">Detailed: a line per time entry</option>
                <option value="grouped">Grouped: a line per project and service</option>
                <option value="simple">Simple: a line per project</option>
              </select>
            ) : null}
            <label style={label}>
              <input
                type="checkbox"
                checked={value.unbilled.expenses}
                onChange={(e) => setUnbilled({ expenses: e.target.checked })}
              />
              Add the client's unbilled expenses
            </label>
            <div className="muted" style={{ fontSize: 12 }}>
              Each invoice pulls in the billable time and expenses not yet billed, up to its issue
              date. With nothing else on the template and nothing unbilled, the invoice is $0.
            </div>
          </fieldset>
          {showStatus ? (
            <div className="field">
              <label htmlFor={`${id}-status`}>Status</label>
              <select
                id={`${id}-status`}
                className="select"
                value={value.status}
                onChange={(e) => set("status", e.target.value)}
              >
                <option value="Active">Active</option>
                <option value="Paused">Paused</option>
                {value.status === "Active" || value.status === "Paused" ? null : (
                  <option value={value.status}>{value.status}</option>
                )}
              </select>
            </div>
          ) : null}
          {templateSourceId ? (
            <Link to="/invoices" search={{ template: templateSourceId }}>
              View invoices from this template
            </Link>
          ) : null}
          <div className="muted" style={{ fontSize: 12 }}>
            Each invoice is created early on its issue date (business time zone). Use ::month::,
            ::quarter:: and ::year:: in lines, notes, terms and the PO number to name the period.
            For last month with its own year, use ::month-1 year::, or ::month-1 year+1:: for a year
            later.
          </div>
        </>
      ) : null}
    </div>
  );
}
