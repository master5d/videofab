// fake-fetch.mjs — подмена globalThis.fetch в стенде
import { appendFileSync } from "node:fs";

const LOG = process.env.VF_FAKE_FETCH_LOG;

globalThis.fetch = async (input, opts = {}) => {
  const url = typeof input === "string" ? input : (input?.url ?? String(input));
  const method = String(opts.method ?? input?.method ?? "GET").toUpperCase();
  if (LOG) appendFileSync(LOG, `${method} ${url}\n`);
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error("fake-fetch: сеть закрыта стендом"), { code: "ECONNREFUSED" });
  throw err;
};
