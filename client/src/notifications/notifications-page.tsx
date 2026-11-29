import React, { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  NotificationApiError,
  NOTIFICATION_PAGE_SIZE,
  notificationsApi,
  type NotificationItem,
  type NotificationReadFilter,
} from "./notifications-api";

type NotificationLoadState = "loading" | "loaded" | "error";

function displayTimestamp(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Unavailable";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZoneName: "short",
  }).format(date);
}

function errorMessage(error: unknown): string {
  if (!(error instanceof NotificationApiError)) return "Notifications are temporarily unavailable. Try again.";
  switch (error.code) {
    case "unauthorized": return "Your session has expired. Sign in again to view notifications.";
    case "network_error": return "Couldn't connect to notifications. Check your connection and try again.";
    case "notifications_unavailable": return "Notifications are temporarily unavailable. Try again shortly.";
    default: return "We couldn't load notifications. Refresh or try again.";
  }
}

function relatedLink(notification: NotificationItem) {
  return notification.relatedResourceType === "PRICE_ALERT"
    ? <Link to="/app/price-alerts">View price alerts</Link>
    : <Link to="/app/history">View order history</Link>;
}

function notifyCountChanged(): void {
  window.dispatchEvent(new Event("signalist:notifications-updated"));
}

export function NotificationsPage() {
  const [notifications, setNotifications] = useState<readonly NotificationItem[]>([]);
  const [page, setPage] = useState(1);
  const [totalItems, setTotalItems] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [readFilter, setReadFilter] = useState<NotificationReadFilter>("all");
  const [loadState, setLoadState] = useState<NotificationLoadState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [busyNotificationId, setBusyNotificationId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const latestRequest = useRef(0);

  const load = useCallback(async (requestedPage: number) => {
    const requestId = ++latestRequest.current;
    setLoadState("loading");
    setError(null);
    try {
      const [result, count] = await Promise.all([
        notificationsApi.list(requestedPage, readFilter),
        notificationsApi.unreadCount(),
      ]);
      if (requestId !== latestRequest.current) return;
      setNotifications(result.notifications);
      setTotalItems(result.totalItems);
      setTotalPages(result.totalPages);
      setUnreadCount(count);
      setLoadState("loaded");
    } catch (loadError) {
      if (requestId !== latestRequest.current) return;
      setError(errorMessage(loadError));
      setLoadState("error");
    }
  }, [readFilter]);

  useEffect(() => {
    void load(page);
  }, [load, page]);

  useEffect(() => {
    const refresh = () => { void load(page); };
    window.addEventListener("signalist:notifications-updated", refresh);
    window.addEventListener("signalist:realtime-resync", refresh);
    return () => {
      window.removeEventListener("signalist:notifications-updated", refresh);
      window.removeEventListener("signalist:realtime-resync", refresh);
    };
  }, [load, page]);

  async function markOneRead(notification: NotificationItem): Promise<void> {
    if (notification.isRead || busyNotificationId !== null) return;
    setBusyNotificationId(notification.id);
    setError(null);
    setNotice(null);
    try {
      const updated = await notificationsApi.markRead(notification.id);
      setNotifications((current) => current.map((item) => item.id === updated.id ? updated : item));
      setUnreadCount((current) => Math.max(0, current - 1));
      setNotice("Notification marked as read.");
      notifyCountChanged();
      await load(page);
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setBusyNotificationId(null);
    }
  }

  async function markAllRead(): Promise<void> {
    if (markingAll || unreadCount === 0) return;
    setMarkingAll(true);
    setError(null);
    setNotice(null);
    try {
      const result = await notificationsApi.markAllRead();
      setNotifications((current) => current.map((item) => item.isRead
        ? item
        : { ...item, isRead: true, readAt: result.readAt }));
      setUnreadCount(result.unreadCount);
      setNotice(result.unreadCount > 0
        ? `${result.updatedCount} notifications marked as read; ${result.unreadCount} unread remain.`
        : result.updatedCount === 0 ? "There were no unread notifications." : "All notifications marked as read.");
      notifyCountChanged();
      await load(page);
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setMarkingAll(false);
    }
  }

  function changeFilter(value: NotificationReadFilter): void {
    setReadFilter(value);
    setPage(1);
  }

  return <React.Fragment><section className="notifications-page" aria-labelledby="notifications-title">
    <header className="notifications-heading">
      <div><p className="eyebrow">Account activity</p><h1 id="notifications-title">Notifications</h1></div>
      <div className="notifications-summary">
        <p><strong>{unreadCount}</strong> unread</p>
        <button className="button button-secondary" type="button" onClick={() => void markAllRead()} disabled={markingAll || unreadCount === 0}>
          {markingAll ? "Marking read..." : "Mark all as read"}
        </button>
      </div>
    </header>
    <p className="notifications-delivery-note">Notifications remain saved to your account. Connected sessions refresh this history when a persisted notification changes.</p>
    <section className="notifications-panel" aria-label="Notification history">
      <div className="notifications-toolbar">
        <label htmlFor="notification-read-filter">Show</label>
        <select id="notification-read-filter" value={readFilter} onChange={(event) => changeFilter(event.target.value as NotificationReadFilter)}>
          <option value="all">All notifications</option>
          <option value="unread">Unread</option>
          <option value="read">Read</option>
        </select>
        <button className="button button-secondary" type="button" onClick={() => void load(page)} disabled={loadState === "loading"}>
          {loadState === "loading" ? "Refreshing..." : "Refresh"}
        </button>
      </div>
      {error && <div className="notifications-error" role="alert"><p>{error}</p><button className="button button-secondary" type="button" onClick={() => void load(page)}>Retry</button></div>}
      {notice && <p className="form-message form-success" role="status">{notice}</p>}
      {loadState === "loading" && <p className="notifications-state" role="status">Loading notifications...</p>}
      {loadState === "loaded" && notifications.length === 0 && <p className="notifications-state">No notifications to display.</p>}
      {loadState === "loaded" && notifications.length > 0 && <ol className="notifications-list">
        {notifications.map((notification) => <li className={`notification-card${notification.isRead ? " notification-card-read" : " notification-card-unread"}`} key={notification.id}>
          <div className="notification-card-heading">
            <div><span className={`notification-category notification-category-${notification.category.toLowerCase().replaceAll("_", "-")}`}>{notification.category === "PRICE_ALERT" ? "Price alert" : "Order"}</span>
              <span className={`notification-state${notification.isRead ? " notification-state-read" : " notification-state-unread"}`}>{notification.isRead ? "Read" : "Unread"}</span></div>
            <time dateTime={notification.createdAt}>{displayTimestamp(notification.createdAt)}</time>
          </div>
          <h2>{notification.title}</h2>
          <p>{notification.message}</p>
          <div className="notification-card-actions">
            {relatedLink(notification)}
            {!notification.isRead && <button className="button button-secondary" type="button" onClick={() => void markOneRead(notification)} disabled={busyNotificationId !== null || markingAll}>
              {busyNotificationId === notification.id ? "Marking read..." : "Mark as read"}
            </button>}
          </div>
        </li>)}
      </ol>}
      {loadState === "loaded" && totalItems > 0 && <footer className="notifications-pagination">
        <p>Page {page} of {totalPages} · {totalItems} notifications</p>
        <div>
          <button className="button button-secondary" type="button" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page <= 1}>Previous</button>
          <button className="button button-secondary" type="button" onClick={() => setPage((current) => current + 1)} disabled={page >= totalPages}>Next</button>
        </div>
      </footer>}
      <span className="visually-hidden">{NOTIFICATION_PAGE_SIZE} notifications per page.</span>
    </section>
  </section></React.Fragment>;
}

export function NotificationNavigationLink() {
  const [unreadCount, setUnreadCount] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      setUnreadCount(await notificationsApi.unreadCount());
    } catch {
      setUnreadCount(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const updateCount = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const unreadCount = event.detail?.unreadCount;
      if (typeof unreadCount === "number" && Number.isSafeInteger(unreadCount) && unreadCount >= 0) {
        setUnreadCount(unreadCount);
      }
    };
    window.addEventListener("signalist:notifications-updated", refresh);
    window.addEventListener("signalist:realtime-resync", refresh);
    window.addEventListener("signalist:notification-count", updateCount);
    return () => {
      window.removeEventListener("signalist:notifications-updated", refresh);
      window.removeEventListener("signalist:realtime-resync", refresh);
      window.removeEventListener("signalist:notification-count", updateCount);
    };
  }, [refresh]);

  const label = unreadCount === null ? "Notifications" : `Notifications, ${unreadCount} unread`;
  return <Link to="/app/notifications" className="notification-nav-link" aria-label={label}>
    Notifications{unreadCount !== null && unreadCount > 0 && <span className="notification-nav-badge">{unreadCount > 99 ? "99+" : unreadCount}</span>}
  </Link>;
}