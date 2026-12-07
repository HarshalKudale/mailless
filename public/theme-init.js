// Applies the saved theme before first paint to avoid a flash (kept external so the CSP can forbid inline scripts).
(function () {
  try {
    var t = localStorage.getItem("cmfr-theme") || "system";
    var dark = t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    if (dark) document.documentElement.classList.add("dark");
  } catch (e) {}
})();
