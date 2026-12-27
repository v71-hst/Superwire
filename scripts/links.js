/**
 * Draws the design links between systems. One link per item, separated by ";":
 *   state | x,y c1x,c1y c2x,c2y x,y | label | problem number
 * state: n normal, p contradicts, q look into, d dimmed, dq dimmed look into
 * @schema 2.11
 * @input links: string = "n|10,40 80,40 120,40 190,40|buy|"
 */
const r1 = (n) => Math.round(n * 10) / 10;
const out = [];
for (const item of String(pencil.input.links).split(";")) {
  if (!item.trim()) continue;
  const [state, coords, label, pin] = item.split("|").map((s) => (s || "").trim());
  const [a, b, c, d] = coords.split(/\s+/).map((s) => s.split(",").map(Number));
  const at = (t) => {
    const u = 1 - t;
    return [0, 1].map((i) => u * u * u * a[i] + 3 * u * u * t * b[i] + 3 * u * t * t * c[i] + t * t * t * d[i]);
  };
  const marked = state === "p" || state === "q", look = state === "q" || state === "dq";
  const color = state === "p" ? "$problem" : state === "q" ? "$look" : "$link", W = marked ? 2.5 : 2;
  const e = at(1), pre = at(0.96), L = Math.hypot(e[0] - pre[0], e[1] - pre[1]) || 1;
  const dx = (e[0] - pre[0]) / L, dy = (e[1] - pre[1]) / L;
  const tip = [e[0] - dx * 3, e[1] - dy * 3], h = 5, l = 6;
  const path = (geometry) => ({ type: "path", name: "Line", x: 0, y: 0, width: pencil.width, height: pencil.height,
    viewBox: [0, 0, pencil.width, pencil.height], geometry, stroke: color, strokeWidth: W });
  const kids = [
    path("M" + a.join(" ") + "C" + b.join(" ") + " " + c.join(" ") + " " + tip.map(r1).join(" ")),
    path("M" + r1(tip[0] - dx * l - dy * h) + " " + r1(tip[1] - dy * l + dx * h) + "L" + r1(tip[0]) + " " + r1(tip[1]) +
      "L" + r1(tip[0] - dx * l + dy * h) + " " + r1(tip[1] - dy * l - dx * h)),
  ];
  if (label) {
    const m = at(0.5), w = Math.round(label.length * 7.2 + 20 + (pin ? 26 : 0));
    kids.push({ type: "frame", name: "Label " + label, x: r1(m[0] - w / 2), y: r1(m[1] - 14), width: w, height: 28,
      layout: "horizontal", gap: 6, justifyContent: "center", alignItems: "center", cornerRadius: 14, fill: "$bg",
      children: [
        ...(pin ? [{ type: "frame", name: "Problem " + pin, width: 22, height: 22, layout: "horizontal", justifyContent: "center",
          alignItems: "center", cornerRadius: look ? 6 : 11, fill: look ? "$look" : "$problem", children: [{ type: "text", content: pin, fontFamily: "$font",
            fontSize: 13, fontWeight: "700", fill: look ? "$on-look" : "$on-problem" }] }] : []),
        { type: "text", content: label, fontFamily: "$font", fontSize: 13, fontWeight: "500", fill: marked ? "$text" : "$text-muted" },
      ] });
  }
  out.push({ type: "group", name: "Link " + label, x: 0, y: 0, opacity: state[0] === "d" ? 0.35 : 1, children: kids });
}
return out;
