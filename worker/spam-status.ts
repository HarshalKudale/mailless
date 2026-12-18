// What counts as spam among stored messages. A message held past an account's allowance (Extension.allowance) is stored as
// `filtered` with the error code HELD, so it needs no status of its own (the table's CHECK allows three), and is neither spam nor in the inbox.

/** The error code of a held message. */
export const HELD = "held";

/** SQL: the message is spam (filtered by a rule, or caught by the honeypot). The partial index `idx_messages_spam` has this word for word. */
export const SPAM = `status IN ('filtered', 'honeypot') AND error_code IS NOT '${HELD}'`;

/** The same for a table alias. */
export const spamOf = (m: string) => `${m}.status IN ('filtered', 'honeypot') AND ${m}.error_code IS NOT '${HELD}'`;

/** SQL for a table alias (or table name): the message isn't held. */
export const notHeld = (m: string) => `${m}.error_code IS NOT '${HELD}'`;
