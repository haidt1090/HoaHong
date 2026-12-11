(() => {
  const root = document.documentElement;
  const systemColor = matchMedia("(prefers-color-scheme: dark)");
  const desktop = matchMedia("(min-width: 67em)");
  const mobile = matchMedia("(max-width: 730px)");
  const choices = {
    size: ["default", "small", "large"],
    width: ["standard", "wide"],
    color: ["light", "auto", "dark"],
  };

  function read(name) {
    try {
      return localStorage.getItem(`hd.appearance.${name}`);
    } catch {
      return null;
    }
  }

  function write(name, value) {
    try {
      localStorage.setItem(`hd.appearance.${name}`, value);
    } catch {
      // The current page still works when the browser blocks storage.
    }
  }

  const preferences = {};
  for (const [name, values] of Object.entries(choices)) {
    const saved = read(name);
    preferences[name] = values.includes(saved) ? saved : values[0];
  }

  function apply() {
    root.dataset.textSize = preferences.size;
    root.dataset.pageWidth = preferences.width;
    const dark = preferences.color === "dark" ||
      (preferences.color === "auto" && systemColor.matches);
    root.dataset.theme = dark ? "dark" : "light";
  }

  apply();
  systemColor.addEventListener("change", apply);

  document.addEventListener("DOMContentLoaded", () => {
    const panel = document.querySelector(".appearance");
    const desktopSlot = panel.parentElement;
    const nextInDesktop = panel.nextElementSibling;
    const mobileSlot = document.querySelector(".mobile-appearance-slot");
    let panelState = read("panel");
    const updatePanel = () => {
      if (!mobile.matches) {
        panel.open = panelState === "open" || (panelState !== "closed" && desktop.matches);
      }
    };

    const placePanel = () => {
      panel.classList.toggle("mobile-disclosure", mobile.matches);
      if (mobile.matches) {
        panel.open = false;
        panel.setAttribute("name", "hd-mobile-nav");
        mobileSlot.append(panel);
      } else {
        panel.removeAttribute("name");
        desktopSlot.insertBefore(panel, nextInDesktop);
        updatePanel();
      }
    };

    placePanel();
    mobile.addEventListener("change", placePanel);
    desktop.addEventListener("change", updatePanel);
    panel.querySelector("summary").addEventListener("click", () => {
      if (mobile.matches) return;
      panelState = panel.open ? "closed" : "open";
      write("panel", panelState);
    });

    for (const input of panel.querySelectorAll('input[type="radio"]')) {
      input.checked = preferences[input.name] === input.value;
      input.addEventListener("change", () => {
        preferences[input.name] = input.value;
        write(input.name, input.value);
        apply();
      });
    }
  });
})();
