try {
  const saved = localStorage.getItem("qp-color-scheme");
  if (saved === "light" || saved === "dark") {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute("content", saved);
  }
} catch {}
