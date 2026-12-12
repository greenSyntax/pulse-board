// The owner key can read any app, so every request names the active one in X-Pulse-App.
// Instead of threading that through each page's fetch calls, one wrapper adds it to the
// dashboard's own /v1 requests. With a per-app read key no app is set and nothing is added.
let active = 0;
export const setActiveApp = (id: number) => { active = id; };

const original = window.fetch.bind(window);
window.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
  if (!active || !url.startsWith("/v1/")) return original(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has("x-pulse-app")) headers.set("x-pulse-app", String(active)); // a call may name another app
  return original(input, { ...init, headers });
};
