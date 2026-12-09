const filters = Array.from(document.querySelectorAll('[data-catalog-filter]'));
const normalizeFilter = value => value.toLowerCase().normalize('NFD').replace(/\p{M}/gu,'').replace(/đ/g,'d').trim();

for (const filter of filters) {
  const search = filter.querySelector('[data-filter-search]');
  const select = filter.querySelector('select');
  const value = filter.querySelector('[data-filter-value]');
  const summary = filter.querySelector('summary');
  const empty = filter.querySelector('[data-filter-empty]');

  const update = () => {
    const term = normalizeFilter(search.value);
    for (const option of select.options) option.hidden = !normalizeFilter(option.textContent).includes(term);
    empty.hidden = Array.from(select.options).some(option => !option.hidden);
  };
  const close = () => { filter.open = false; summary.focus(); };
  const choose = () => {
    const choice = select.selectedOptions[0];
    if (choice) value.textContent = choice.textContent;
    close();
  };

  search.addEventListener('input',update);
  search.addEventListener('keydown',event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const matches = Array.from(select.options).filter(option => !option.hidden);
    if (matches.length === 1) { select.value = matches[0].value; choose(); }
    else if (matches.length) select.focus();
  });
  select.addEventListener('change',choose);
  select.addEventListener('keydown',event => {
    if (event.key === 'Enter') { event.preventDefault(); choose(); }
  });
  filter.addEventListener('keydown',event => {
    if (event.key === 'Escape' && filter.open) { event.preventDefault(); close(); }
  });
  filter.addEventListener('toggle',() => {
    if (!filter.open) return;
    for (const other of filters) if (other !== filter) other.open = false;
    search.value = '';
    update();
    search.focus();
  });
}

document.addEventListener('click',event => {
  for (const filter of filters) if (!filter.contains(event.target)) filter.open = false;
});

for (const group of document.querySelectorAll('.catalog-expiries')) {
  const stock = group.closest('tr').querySelector('[data-stock-total]');
  if (!stock) continue;
  const total = stock.textContent;
  const expiries = Array.from(group.querySelectorAll('[data-expiry-stock]'));
  const updateStock = () => {
    stock.textContent = expiries.find(expiry => expiry.open)?.dataset.expiryStock ?? total;
  };
  for (const expiry of expiries) expiry.addEventListener('toggle',updateStock);
  updateStock();
}
