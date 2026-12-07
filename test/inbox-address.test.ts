import { describe, expect, it } from "vitest";
import { parseInboxInput, ValidationError, type InternalInbox } from "../worker/inboxes";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const body = { name: "Contact form", mode: "browser", allowed_origins: ["https://example.com"] };

describe("inbox address (public URL id)", () => {
  it("is a random UUID made on creation, whatever the request says", () => {
    const a = parseInboxInput({ ...body, slug: "contact-form" });
    const b = parseInboxInput(body);
    expect(a.slug).toMatch(UUID);
    expect(b.slug).toMatch(UUID);
    expect(a.slug).not.toBe(b.slug);
  });

  it("can't be changed by an edit", () => {
    const created = parseInboxInput(body);
    const existing = { ...created, id: "m1", status: "active" } as unknown as InternalInbox;
    const edited = parseInboxInput({ ...body, name: "Renamed", slug: "something-else" }, existing);
    expect(edited.name).toBe("Renamed");
    expect(edited.slug).toBe(created.slug);
  });
});

describe("email forwarding is optional", () => {
  it("an inbox needs no email address at all", () => {
    const i = parseInboxInput(body);
    expect(i.forward_enabled).toBe(false);
    expect(i.forward_to).toEqual([]);
    expect(i.sender_email).toBe("");
  });

  it("forwarding on needs at least one address and a sender", () => {
    expect(() => parseInboxInput({ ...body, forward_enabled: true })).toThrow(ValidationError);
    expect(() => parseInboxInput({ ...body, forward_enabled: true, forward_to: ["me@example.com"] })).toThrow(/sent from/);
    const ok = parseInboxInput({ ...body, forward_enabled: true, forward_to: ["me@example.com"], sender_email: "contact@example.com" });
    expect(ok.forward_enabled).toBe(true);
  });

  it("lowercases and de-duplicates addresses, and rejects bad ones", () => {
    const i = parseInboxInput({ ...body, forward_to: ["Me@Example.com", "me@example.com", "you@example.com"] });
    expect(i.forward_to).toEqual(["me@example.com", "you@example.com"]);
    expect(() => parseInboxInput({ ...body, forward_to: ["nope"] })).toThrow(/not a valid email/);
    expect(() => parseInboxInput({ ...body, forward_to: Array.from({ length: 11 }, (_, n) => `a${n}@example.com`) })).toThrow(/At most/);
  });

  it("keeps the addresses when forwarding is switched off, so turning it on again needs no retyping", () => {
    const created = parseInboxInput({ ...body, forward_enabled: true, forward_to: ["me@example.com"], sender_email: "contact@example.com" });
    const existing = { ...created, id: "m1", status: "active" } as unknown as InternalInbox;
    const off = parseInboxInput({ forward_enabled: false }, existing);
    expect(off.forward_enabled).toBe(false);
    expect(off.forward_to).toEqual(["me@example.com"]);
    expect(off.sender_email).toBe("contact@example.com");
  });
});
