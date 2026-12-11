const searchPanel = document.querySelector(".mobile-search");
searchPanel.addEventListener("toggle", () => {
  if (searchPanel.open) {
    searchPanel.querySelector('input[type="search"]').focus();
  }
});

const tocPanel = document.querySelector(".mobile-toc");
tocPanel?.addEventListener("click", (event) => {
  const link = event.target.closest?.('a[href^="#"]');
  if (!link) return;
  tocPanel.open = false;
  const heading = document.getElementById(link.hash.slice(1));
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
});

document.addEventListener("click", (event) => {
  for (const panel of document.querySelectorAll(".mobile-disclosure[open]")) {
    if (!panel.contains(event.target)) panel.open = false;
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const panel = document.querySelector(".mobile-disclosure[open]");
  if (!panel) return;
  event.preventDefault();
  panel.open = false;
  panel.querySelector("summary").focus();
});

matchMedia("(max-width: 730px)").addEventListener("change", () => {
  for (const panel of document.querySelectorAll(".mobile-disclosure[open]")) {
    panel.open = false;
  }
});
