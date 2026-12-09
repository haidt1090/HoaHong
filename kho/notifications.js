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

  const refresh = async () => {
    if (document.hidden || busy) return;
    busy = true;
    try {
      const response = await fetch(bell.dataset.notifications,{cache:'no-store'});
      if (!response.ok) return;
      const {items,outcome} = await response.json();
      const total = items.reduce((sum,item) => sum+item.count,0);
      badge.textContent = total > 99 ? '99+' : String(total);
      badge.hidden = total === 0;
      bell.setAttribute('aria-label',total ? `Thông báo: ${total} mục cần xử lý` : 'Thông báo');

      if (previous) {
        const raised = items.find(item => item.count > (previous.counts.get(item.key) ?? 0));
        const hasOutcome = outcome && outcome.id !== previous.outcome;
        if (raised || hasOutcome) {
          notice.textContent = hasOutcome ? 'Yêu cầu tài sản của bạn có kết quả mới. Xem thông báo.' : `${raised.count} · ${raised.label}`;
          notice.hidden = false;
          clearTimeout(timer);
          timer = setTimeout(() => { notice.hidden = true; },8000);
        }
      }
      previous = {counts:new Map(items.map(item => [item.key,item.count])),outcome:outcome?.id};
    } catch {
      // Keep the last count when Wi-Fi drops temporarily.
    } finally {
      busy = false;
    }
  };
  refresh();
  setInterval(refresh,30000);
  document.addEventListener('visibilitychange',refresh);
}
