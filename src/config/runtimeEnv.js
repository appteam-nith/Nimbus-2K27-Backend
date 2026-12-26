// Relaxed defaults are allowed only when NODE_ENV says so explicitly. A missing or
// unknown value (for example "staging") is treated like production.
export function isDevOrTest(env = process.env) {
  return env.NODE_ENV === "development" || env.NODE_ENV === "test";
}
