// Plain http only on your own network; https answers tell the browser to stay on https.

import { describe, expect, it } from "vitest";
import { isLocalHost, plainHttp, withHsts } from "../worker/transport";
import { createWorker } from "../worker/app";
import type { Env } from "../worker/env";

describe("which hosts may use plain http", () => {
  it("allows this machine and private networks", () => {
    for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "192.168.1.5", "172.16.0.9", "172.31.255.1", "169.254.1.1", "[::1]", "nas", "mail.lan", "box.local", "x.home.arpa", "fd12:3456::1", "fe80::1"]) {
      expect(isLocalHost(h), h).toBe(true);
    }
  });
  it("refuses the internet", () => {
    for (const h of ["mail.example.com", "x.workers.dev", "8.8.8.8", "172.32.0.1", "192.169.0.1", "11.0.0.1", "2001:db8::1", "localhost.example.com", "1234"]) {
      expect(isLocalHost(h), h).toBe(false);
    }
  });
});

describe("a plain http request", () => {
  it("is sent to https when it is a page, and refused when it carries anything", async () => {
    const get = plainHttp(new Request("http://mail.example.com/inboxes?x=1"))!;
    expect(get.status).toBe(308);
    expect(get.headers.get("location")).toBe("https://mail.example.com/inboxes?x=1");
    const post = plainHttp(new Request("http://mail.example.com/v1/in/abc", { method: "POST", body: "{}" }))!;
    expect(post.status).toBe(403);
    expect(((await post.json()) as { error: { code: string } }).error.code).toBe("https_required");
  });

  it("goes through on a local network, and https always does", () => {
    expect(plainHttp(new Request("http://192.168.1.5:8787/v1/in/abc", { method: "POST", body: "{}" }))).toBeNull();
    expect(plainHttp(new Request("https://mail.example.com/v1/in/abc", { method: "POST", body: "{}" }))).toBeNull();
  });

  it("never reaches the Worker's routes or database", async () => {
    const env = { DB: null, ASSETS: { fetch: () => new Response("dashboard") } } as unknown as Env;
    const r = await createWorker().fetch(new Request("http://mail.example.com/api/admin/login", { method: "POST", body: '{"password":"x"}' }), env, {} as ExecutionContext);
    expect(r.status).toBe(403);
  });
});

describe("https answers", () => {
  it("carry HSTS, without subdomains; plain http on a local network doesn't", async () => {
    const env = { ASSETS: { fetch: async () => new Response("dashboard") } } as unknown as Env;
    const worker = createWorker();
    const secure = await worker.fetch(new Request("https://mail.example.com/"), env, {} as ExecutionContext);
    expect(secure.headers.get("strict-transport-security")).toBe("max-age=31536000");
    const local = await worker.fetch(new Request("http://192.168.1.5:8787/"), env, {} as ExecutionContext);
    expect(local.headers.get("strict-transport-security")).toBeNull();
    expect(withHsts(new Request("http://localhost/"), new Response("x")).headers.get("strict-transport-security")).toBeNull();
  });
});
