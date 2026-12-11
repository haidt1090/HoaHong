const editor = document.querySelector("[data-editor]");
if (editor) {
  const content = editor.querySelector("[contenteditable]");
  const originalImages = new Map(
    [...content.querySelectorAll("img[data-source-image]")].map((image) => [
      image.dataset.sourceImage,
      image.getAttribute("src"),
    ]),
  );
  for (const button of editor.querySelectorAll("[data-command]")) {
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      content.focus();
      document.execCommand(button.dataset.command, false, button.dataset.value);
    });
  }
  editor.addEventListener("submit", () => {
    const submitted = originalImages.size ? content.cloneNode(true) : content;
    for (const image of submitted.querySelectorAll("img[data-source-image]")) {
      const source = originalImages.get(image.dataset.sourceImage);
      if (source && image.getAttribute("src") === source) {
        image.removeAttribute("src");
      } else {
        image.removeAttribute("data-source-image");
      }
    }
    editor.elements.html.value = submitted.innerHTML;
  });
}

for (const form of document.querySelectorAll("[data-confirm]")) {
  form.addEventListener("submit", (event) => {
    if (!window.confirm(form.dataset.confirm)) event.preventDefault();
  });
}
