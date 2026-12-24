import { changedFields } from "../../lib/changed-fields";

type Values = Record<string, unknown>;

/** Where a business's email is sent from, and through what: what an owner reviews and confirms. */
const EMAIL_SENDING = ["provider", "smtpHost", "smtpPort", "smtpUser", "smtpFrom"];

/** A secret is for the account it was typed for: a new one is saved with those fields as shown. */
const SECRET_IS_FOR: Record<string, string[]> = {
  smtpPass: ["provider", "smtpHost", "smtpPort", "smtpUser"],
  apiKey: ["provider"],
  paypalClientSecret: ["paypalClientId", "paypalSandbox"],
  plaidSecret: ["plaidClientId", "plaidEnv"],
};

/**
 * What a Settings section saves: only what was changed on the page since it opened, as anything
 * else can have been changed elsewhere. An untouched secret is "" before and after, so it's left
 * out (the server keeps it); null clears it.
 */
export function settingsToSave(
  opened: Values,
  form: Values,
  { confirmSending = false }: { confirmSending?: boolean } = {},
): Values {
  const changes: Values = changedFields(opened, form);
  // The logo and the banner are saved on the business when they're uploaded.
  delete changes.logoId;
  delete changes.logoUrl;
  delete changes.bannerUrl;
  if (changes.templates)
    changes.templates = changedFields(opened.templates as Values, form.templates as Values);
  const withShown = (fields: string[]) => {
    for (const field of fields) changes[field] = form[field];
  };
  for (const [secret, fields] of Object.entries(SECRET_IS_FOR))
    if (changes[secret]) withShown(fields);
  if (confirmSending) withShown(EMAIL_SENDING);
  // None is saved yet: the one on the page is the browser's.
  if (form.timezoneSet === false && changes.timezone === undefined) {
    changes.timezone = form.timezone;
    changes.timezoneIfUnset = true;
  }
  return changes;
}
