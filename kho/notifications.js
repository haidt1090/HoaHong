const bell = document.querySelector('[data-notifications]');
if (bell) {
  const badge = bell.querySelector('.notification-badge');
  const notice = document.createElement('a');
  notice.className = 'notification-toast';
  notice.href = bell.href;
  notice.setAttribute('aria-live','polite');
  notice.hidden = true;
  document.body.append(notice);
  let previous;
  let timer;
  let busy = false;
  let displayedRevision;
  const panels = Array.from(document.querySelectorAll('[data-live-kho]'));
  const assetRequests = document.getElementById('yeu-cau-tai-san');
  const isAssetAlert = item => item.key === 'asset-review' || item.key === 'receipts';
  const statusUrl = new URL(bell.dataset.notifications,location.href);
  if (panels.length) statusUrl.searchParams.set('live','1');

  const refreshPanels = async revision => {
    if (!panels.length || revision === displayedRevision || panels.some(panel => panel.contains(document.activeElement))) return;
    const response = await fetch(location.href,{cache:'no-store',redirect:'error'});
    if (!response.ok) return;
    const documentCopy = new DOMParser().parseFromString(await response.text(),'text/html');
    if (panels.some(panel => panel.contains(document.activeElement))) return;
    for (const panel of panels) {
      const next = documentCopy.getElementById(panel.id);
      if (next && panel.innerHTML !== next.innerHTML) panel.replaceChildren(...next.childNodes);
    }
    displayedRevision = revision;
  };

  const refresh = async () => {
    if (document.hidden || busy) return;
    busy = true;
    try {
      const response = await fetch(statusUrl,{cache:'no-store'});
      if (!response.ok) return;
      const {items,outcome,pending} = await response.json();
      const total = items.reduce((sum,item) => sum+item.count,0);
      badge.textContent = total > 99 ? '99+' : String(total);
      badge.hidden = total === 0;
      bell.setAttribute('aria-label',total ? `Thông báo: ${total} mục cần xử lý` : 'Thông báo');

      const jumpToRequests = Boolean(assetRequests && (previous
        ? items.some(item => isAssetAlert(item) && item.count > (previous.counts.get(item.key) ?? 0))
        : !location.search && !location.hash && items.some(isAssetAlert)));
      if (previous) {
        const raised = items.find(item => item.count > (previous.counts.get(item.key) ?? 0));
        const hasOutcome = outcome && outcome.id !== previous.outcome;
        if (raised || hasOutcome) {
          notice.textContent = hasOutcome ? 'Yêu cầu tài sản của bạn có kết quả mới. Xem thông báo.' : `${raised.count} · ${raised.label}`;
          notice.href = hasOutcome ? bell.href : raised.href;
          notice.hidden = false;
          clearTimeout(timer);
          timer = setTimeout(() => { notice.hidden = true; },8000);
        }
      }
      previous = {counts:new Map(items.map(item => [item.key,item.count])),outcome:outcome?.id};
      await refreshPanels(JSON.stringify([items,outcome,pending]));
      if (jumpToRequests && !document.activeElement?.matches('input,select,textarea,[contenteditable]')) {
        assetRequests.scrollIntoView({block:'start'});
      }
    } catch {
      // Keep the last count when Wi-Fi drops temporarily.
    } finally {
      busy = false;
    }
  };
  refresh();
  setInterval(refresh,10000);
  document.addEventListener('visibilitychange',refresh);
  window.addEventListener('online',refresh);
}
