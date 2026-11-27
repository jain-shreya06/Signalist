import assert from "node:assert/strict";
import { createElement } from "react";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalReact = Object.getOwnPropertyDescriptor(globalThis, "React");

test("protected app route renders only the session check before authentication resolves", async () => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { origin: "http://localhost" } },
  });
  Object.defineProperty(globalThis, "React", { configurable: true, value: React });
  let ProtectedRoute: typeof import("../client/src/auth/protected-route.tsx").ProtectedRoute;
  let AuthProvider: typeof import("../client/src/auth/session-context.tsx").AuthProvider;
  let MemoryRouter: typeof import("react-router-dom").MemoryRouter;
  let Route: typeof import("react-router-dom").Route;
  let Routes: typeof import("react-router-dom").Routes;
  try {
    [{ ProtectedRoute }, { AuthProvider }, { MemoryRouter, Route, Routes }] = await Promise.all([
      import("../client/src/auth/protected-route.tsx"),
      import("../client/src/auth/session-context.tsx"),
      import("react-router-dom"),
    ]);
    const html = renderToStaticMarkup(createElement(
      MemoryRouter,
      { initialEntries: ["/app"] },
      createElement(AuthProvider, null, createElement(
        Routes,
        null,
        createElement(Route, { element: createElement(ProtectedRoute) },
          createElement(Route, { path: "/app", element: createElement("p", null, "Private portfolio") }),
        ),
      )),
    ));

    assert.match(html, /Checking your session/);
    assert.doesNotMatch(html, /Private portfolio/);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (originalReact) Object.defineProperty(globalThis, "React", originalReact);
    else Reflect.deleteProperty(globalThis, "React");
  }
});