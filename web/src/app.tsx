import { readableAddress } from '@web/address.ts';
import { AppShell, FrameFailure } from '@web/components/app-shell.tsx';
import { PageFailure } from '@web/components/dead-end.tsx';
import { DoorFailure } from '@web/components/door.tsx';
import { ArchivePage } from '@web/routes/archive.tsx';
import { AuthorizePage } from '@web/routes/authorize.tsx';
import { BoardPage } from '@web/routes/board.tsx';
import { ConnectPage } from '@web/routes/connect.tsx';
import { LoginPage } from '@web/routes/login.tsx';
import { NotFoundPage } from '@web/routes/not-found.tsx';
import { SETTINGS_ROUTE } from '@web/routes/settings/routes.tsx';
import { SignedInPage } from '@web/routes/signed-in.tsx';
import { TicketRoute } from '@web/routes/ticket.tsx';
import { TodayPage } from '@web/routes/today.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { createBrowserRouter, Navigate, Outlet, type RouteObject, useLocation } from 'react-router';

const DEVELOPMENT_ROUTES: RouteObject[] = import.meta.env.DEV
  ? [
      {
        path: '/ui',
        lazy: async () => ({ Component: (await import('@web/routes/gallery.tsx')).GalleryPage }),
        hydrateFallbackElement: <Wait rows={7} />,
      },
    ]
  : [];

function Home() {
  const { search } = useLocation();
  return <Navigate to={{ pathname: '/today', search }} replace />;
}

const DESK_PAGES: RouteObject[] = [
  { index: true, element: <Home /> },
  { path: '/today', element: <TodayPage /> },
  { path: '/board', element: <BoardPage /> },
  { path: '/archive', element: <ArchivePage /> },
  { path: '/tickets/:key', element: <TicketRoute /> },
  { path: '/connect', element: <ConnectPage /> },
  SETTINGS_ROUTE,
  { path: '*', element: <NotFoundPage /> },
];

const DOOR_PAGES: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  { path: '/connect/authorize', element: <AuthorizePage /> },
  { path: '/signed-in', element: <SignedInPage /> },
];

function Addressed() {
  const { pathname } = useLocation();
  return readableAddress(pathname) ? <Outlet /> : <NotFoundPage />;
}

export function shellRoute(pages: RouteObject[]): RouteObject {
  return {
    element: <AppShell />,
    errorElement: <FrameFailure />,
    children: [{ errorElement: <PageFailure />, children: [{ element: <Addressed />, children: pages }] }],
  };
}

export const DESK_ROUTES: RouteObject[] = [
  ...DEVELOPMENT_ROUTES,
  { errorElement: <DoorFailure />, children: DOOR_PAGES },
  shellRoute(DESK_PAGES),
];

export function createDeskRouter() {
  return createBrowserRouter(DESK_ROUTES);
}
