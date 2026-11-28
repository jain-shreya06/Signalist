import { Navigate, Route, Routes } from "react-router-dom";
import { AccountPage } from "@/auth/account-page";
import { ApplicationLayout, ApplicationHome, SignInPage, SignUpPage } from "@/auth/auth-pages";
import { ProtectedRoute } from "@/auth/protected-route";
import { WatchlistsPage } from "@/watchlists/watchlists-page";
import { LimitOrdersPage } from "@/orders/limit-orders-page";
import { HistoryPage } from "@/history/history-page";
import { PriceAlertsPage } from "@/price-alerts/price-alerts-page";
import { NotificationsPage } from "@/notifications/notifications-page";

function NotFound() {
  return <main className="auth-loading"><h1>Page not found</h1><a href="/app">Return to Signalist</a></main>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/app" replace />} />
      <Route path="/sign-in" element={<SignInPage />} />
      <Route path="/sign-up" element={<SignUpPage />} />
      <Route element={<ProtectedRoute />}>
        <Route path="/app" element={<ApplicationLayout />}>
          <Route index element={<ApplicationHome />} />
          <Route path="account" element={<AccountPage />} />
          <Route path="watchlists" element={<WatchlistsPage />} />
          <Route path="orders" element={<LimitOrdersPage />} />
          <Route path="history" element={<HistoryPage />} />
          <Route path="price-alerts" element={<PriceAlertsPage />} />
          <Route path="notifications" element={<NotificationsPage />} />
        </Route>
      </Route>
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
