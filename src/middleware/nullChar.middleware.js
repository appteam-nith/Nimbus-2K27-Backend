/** PostgreSQL text cannot hold U+0000, so reject it as bad input instead of failing with 500. */
export default function rejectNullCharacters(req, res, next) {
  const stack = [req.body, req.query];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === "string") {
      if (value.includes("\u0000")) {
        return res.status(400).json({ success: false, message: "Invalid characters in request" });
      }
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) stack.push(key, child);
    }
  }
  return next();
}
