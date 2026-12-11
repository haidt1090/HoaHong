const codeInput = document.getElementById('asset-stock-code');
const nameInput = document.getElementById('asset-stock-name');
const codeKey = code => code.trim().replace(/[A-Z]/g, letter => letter.toLowerCase());
const stockNames = new Map(Array.from(codeInput.list?.options || [], option => [codeKey(option.value), option.dataset.name]));
const lookupUrl = codeInput.dataset?.lookupUrl;
let filledName = stockNames.get(codeKey(codeInput.value));
let pendingLookup;

function applyName(match) {
  if (match !== undefined) nameInput.value = match;
  else if (nameInput.value === filledName) nameInput.value = '';
  filledName = match;
}

async function fillAssetName() {
  pendingLookup?.abort();
  const code = codeKey(codeInput.value);
  if (!lookupUrl || !code) { applyName(stockNames.get(code)); return; }
  const request = new AbortController();
  pendingLookup = request;
  try {
    const response = await fetch(`${lookupUrl}?${new URLSearchParams({code})}`,{signal:request.signal});
    if (response.ok) {
      const result = await response.json();
      if (!request.signal.aborted) applyName(result.name ?? undefined);
    }
  } catch (error) {
    if (error.name !== 'AbortError') applyName(undefined);
  }
}

codeInput.addEventListener('input', fillAssetName);
codeInput.addEventListener('change', fillAssetName);

const personKey = value => value.toLowerCase().normalize('NFD').replace(/\p{M}/gu,'').replace(/đ/g,'d').trim();
for (const picker of document.querySelectorAll('[data-person-picker]')) {
  const search = picker.querySelector('[data-person-search]');
  const select = picker.querySelector('select');
  const empty = picker.querySelector('[data-person-empty]');
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const panel = document.createElement('div');
  const list = document.createElement('div');
  summary.className = 'asset-person-current';
  panel.className = 'asset-person-panel';
  list.className = 'asset-person-choices';
  panel.append(search,empty,list);
  details.append(summary,panel);
  picker.append(details);
  select.hidden = true;
  const updateLabel = () => {
    summary.textContent = select.selectedOptions[0]?.textContent || '';
    summary.setAttribute('aria-label',`${select.getAttribute('aria-label')}: ${summary.textContent}`);
  };
  const choose = option => {
    select.value = option.value;
    updateLabel();
    details.open = false;
    summary.focus();
  };
  const options = Array.from(select.options,option => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = option.textContent;
    button.addEventListener('click',() => choose(option));
    list.append(button);
    return {option,button,key:personKey(option.textContent)};
  });
  const update = () => {
    const term = personKey(search.value);
    for (const item of options) item.button.hidden = Boolean(item.option.value) && !item.key.includes(term);
    empty.hidden = !term || options.some(item => item.option.value && !item.button.hidden);
  };
  updateLabel();
  search.addEventListener('input',update);
  summary.addEventListener('click',event => {
    if (details.open) return;
    event.preventDefault();
    details.open = true;
    search.value = '';
    update();
    search.focus();
  });
  details.addEventListener('keydown',event => {
    if (event.key === 'Escape' && details.open) {
      event.preventDefault();
      details.open = false;
      summary.focus();
    }
  });
  search.addEventListener('keydown',event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const matches = options.filter(item => item.option.value && !item.button.hidden);
    if (matches.length === 1) choose(matches[0].option);
    else matches[0]?.button.focus();
  });
  document.addEventListener('click',event => {
    if (!picker.contains(event.target)) details.open = false;
  });
}
