import { describe, expect, it, vi } from "vitest";
import { createApp } from "../worker/app";
import { ensureSchema } from "../worker/schema";
import { limitKey } from "../worker/ratelimit";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";
import { client } from "./helpers/accounts";

const SAVED = "a-long-random-password";
const SECRET = "the-secret-from-cloudflare";

async function dashboard() {
  const { d1 } = sqliteD1();
  const env = { DB: d1, EMAIL: { send: vi.fn() } } as unknown as Env;
  await ensureSchema(env);
  const { request } = client(createApp(), env);
  const post = (path: string, body: unknown, ip: string) =>
    request(`/api/admin${path}`, { method: "POST", headers: { "content-type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify(body) });
  expect((await post("/setup", { password: SAVED }, "203.0.113.1")).status).toBe(200);
  return { env, post };
}

describe("password guessing from one address", () => {
  it("doesn't lock the owner out from another address (the reported case: 110 wrong logins)", async () => {
    const w = await dashboard();
    for (let i = 0; i < 110; i++) await w.post("/login", { password: "wrong-guess-number-" + i }, "198.51.100.7");
    expect((await w.post("/login", { password: "another-guess" }, "198.51.100.7")).status).toBe(429);
    expect((await w.post("/login", { password: SAVED }, "192.0.2.50")).status).toBe(200);
  });

  it("still caps guesses across the whole instance once each address has used its own share", async () => {
    const w = await dashboard();
    for (let n = 0; n < 10; n++) for (let i = 0; i < 10; i++) await w.post("/login", { password: "wrong" }, `198.51.100.${n}`);
    expect((await w.post("/login", { password: SAVED }, "192.0.2.50")).status).toBe(429);
  });

  it("leaves ADMIN_PASSWORD recovery open while sign-in is being flooded", async () => {
    const w = await dashboard();
    w.env.ADMIN_PASSWORD = SECRET;
    for (let n = 0; n < 11; n++) for (let i = 0; i < 11; i++) await w.post("/login", { password: "wrong" }, `198.51.100.${n}`);
    expect((await w.post("/login", { password: SAVED }, "192.0.2.50")).status).toBe(429);
    expect((await w.post("/recover", { admin_password: SECRET }, "192.0.2.50")).status).toBe(200);
  });

  it("treats a whole IPv6 /64 as one visitor", async () => {
    const w = await dashboard();
    for (let i = 0; i < 11; i++) await w.post("/login", { password: "wrong" }, `2001:db8:1:2::${(i + 1).toString(16)}`);
    expect((await w.post("/login", { password: SAVED }, "2001:db8:1:2:ffff:eeee:dddd:cccc")).status).toBe(429);
    expect((await w.post("/login", { password: SAVED }, "2001:db8:1:3::1")).status).toBe(200);
  });
});

describe("limitKey", () => {
  it("keeps IPv4 addresses as they are", () => {
    expect(limitKey("203.0.113.9")).toBe("203.0.113.9");
  });
  it("reduces IPv6 to its /64, however it is written", () => {
    expect(limitKey("2001:db8:1:2::5")).toBe("2001:db8:1:2::/64");
    expect(limitKey("2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(limitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(limitKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
  });
  it("leaves anything else alone", () => {
    expect(limitKey("unknown")).toBe("unknown");
    expect(limitKey("not:an:address:at:all:zz")).toBe("not:an:address:at:all:zz");
  });
});
