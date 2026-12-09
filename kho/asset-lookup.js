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
