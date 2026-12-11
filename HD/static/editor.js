const editor = document.querySelector("[data-editor]");
if (editor) {
  const content = editor.querySelector("[contenteditable]");
  for (const button of editor.querySelectorAll("[data-command]")) {
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      content.focus();
      document.execCommand(button.dataset.command, false, button.dataset.value);
    });
  }
  editor.addEventListener("submit", () => {
    editor.elements.html.value = content.innerHTML;
  });
}

for (const form of document.querySelectorAll("[data-confirm]")) {
  form.addEventListener("submit", (event) => {
    if (!window.confirm(form.dataset.confirm)) event.preventDefault();
  });
}
