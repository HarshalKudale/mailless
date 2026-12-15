import { describe, expect, it } from "vitest";
import { agentCounts, agentName, heatmapOf, percentile } from "../worker/insights";

describe("percentile", () => {
  it("reads a histogram", () => {
    const h = [{ d: 10, n: 90 }, { d: 500, n: 10 }];
    expect(percentile(h, 0.5)).toBe(10);
    expect(percentile(h, 0.95)).toBe(500);
    expect(percentile([{ d: 40, n: 1 }], 0.95)).toBe(40);
    expect(percentile([], 0.5)).toBeNull();
  });
  it("doesn't care what order the rows come in", () => {
    expect(percentile([{ d: 300, n: 1 }, { d: 20, n: 1 }, { d: 100, n: 1 }], 0.5)).toBe(100);
  });
});

describe("agents", () => {
  it("names browsers and sorts everything else as servers and scripts", () => {
    expect(agentName("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36")).toBe("Chrome");
    expect(agentName("Mozilla/5.0 (X11) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0")).toBe("Edge");
    expect(agentName("Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15")).toBe("Safari");
    expect(agentName("Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0")).toBe("Firefox");
    expect(agentName("curl/8.5.0")).toBe("Servers and scripts");
    expect(agentName("GitHub-Hookshot/abc")).toBe("Servers and scripts");
    expect(agentName("Mozilla/5.0 (compatible; Something)")).toBe("Other");
  });
  it("adds the user agents of one browser up, and folds the tail into Other", () => {
    const rows = [
      { user_agent: "Mozilla/5.0 Chrome/1 Safari/1", n: 5 }, { user_agent: "Mozilla/5.0 Chrome/2 Safari/2", n: 4 },
      { user_agent: "curl/8", n: 3 }, { user_agent: "Mozilla/5.0 Firefox/9", n: 2 },
      { user_agent: "Mozilla/5.0 Edg/9 Chrome/9", n: 2 }, { user_agent: "Mozilla/5.0 Version/1 Safari/1", n: 1 },
      { user_agent: "Mozilla/5.0 (compatible)", n: 1 },
    ];
    expect(agentCounts(rows)).toEqual([
      { name: "Chrome", count: 9 }, { name: "Servers and scripts", count: 3 }, { name: "Firefox", count: 2 }, { name: "Edge", count: 2 }, { name: "Safari", count: 1 },
      { name: "Other", count: 1 },
    ]);
  });
});

describe("heatmap", () => {
  it("puts Monday first and Sunday last", () => {
    const g = heatmapOf([{ dow: 1, hr: 9, n: 4 }, { dow: 0, hr: 23, n: 2 }, { dow: 1, hr: 9, n: 1 }]);
    expect(g).toHaveLength(7);
    expect(g[0][9]).toBe(5);
    expect(g[6][23]).toBe(2);
    expect(g.flat().reduce((a, b) => a + b, 0)).toBe(7);
  });
});
