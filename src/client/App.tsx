// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { CSFLOAT_OFF, eurosToCents, formatAutoSyncMin, formatEuro, formatMoment, relTime } from './format'
import { api } from './api'
import { PortfolioBar } from './PortfolioBar'
import { ItemCard } from './ItemCard'
import { DetailModal, type SellAction } from './DetailModal'
import { dismissError, shownErrors } from './syncErrors'
import { Overlay } from './Dialog'
import { Field } from './Fields'
import { LedgerPage } from './LedgerPage'
import type { DumpResult } from '../shared/dump'
import { filterItems, STATUS_FILTERS, STRATEGY_FILTERS, type StatusFilter, type StrategyFilter } from './filter'
import { VENUE_LABEL, type Venue } from '../shared/fees'
import { groupByRarity, type RarityGroup } from './grouping'
import { canSell, cardTime, itemState, resolvedSells } from './itemState'
import { CsfloatTodoBanner } from './Csfloat'
// Types only: nothing of the server ends up in the bundle.
import type { GridItem, GridResponse, SyncStatus } from '../server/sync'

interface AuthStatus {
  loggedIn: boolean
  providers?: string[]
  steamid: string | null
  accountName?: string | null
  pendingLogin?: 'approval' | 'email' | 'mobile' | null
  session?: { state: 'valid' | 'dead' | 'throttled' | 'unknown'; checkedAt: string | null }
}

type LoginResponse =
  | { loggedIn: true; steamid: string }
  | { needsApproval: true }
  | { needsCode: true; guard: 'email' | 'mobile'; emaildomain?: string }

interface LogLine {
  kind: 'ok' | 'warn' | 'err'
  text: string
}

const THEMES = [
  { id: 'onyx', label: 'Onyx', bg: '#0b0d10', accent: '#b9e233' },
  { id: 'dusk', label: 'Dusk', bg: '#0d0b1a', accent: '#8b7bff' },
  { id: 'ember', label: 'Ember', bg: '#151009', accent: '#ffb454' },
  { id: 'blue', label: 'Blue', bg: '#0a0e1c', accent: '#5b8cff' },
] as const

type ThemeId = (typeof THEMES)[number]['id']

const VIEWS = [
  { id: 'inventory', label: 'Inventory' },
  { id: 'ledger', label: 'Buys & sales' },
] as const

type ViewId = (typeof VIEWS)[number]['id']

function ThemePicker({ theme, onPick }: { theme: ThemeId; onPick: (id: ThemeId) => void }) {
  return (
    <div
      className="theme-picker"
      role="radiogroup"
      aria-label="UI style"
      onKeyDown={(e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
        if (!step || e.altKey || e.ctrlKey || e.metaKey) return
        e.preventDefault()
        const at = (THEMES.findIndex((t) => t.id === theme) + step + THEMES.length) % THEMES.length
        onPick(THEMES[at].id)
        ;(e.currentTarget.children[at] as HTMLElement).focus()
      }}
    >
      {THEMES.map((t) => (
        <button
          key={t.id}
          type="button"
          role="radio"
          aria-checked={theme === t.id}
          tabIndex={theme === t.id ? 0 : -1}
          className={`theme-chip${theme === t.id ? ' active' : ''}`}
          onClick={() => onPick(t.id)}
        >
          <span className="theme-swatch" style={{ background: t.bg }}>
            <span className="theme-swatch-dot" style={{ background: t.accent }} />
          </span>
          <span className="theme-label">{t.label}</span>
        </button>
      ))}
    </div>
  )
}

const without = <T,>(record: Record<string, T>, key: string) => Object.fromEntries(Object.entries(record).filter(([k]) => k !== key))

export default function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null)
  const [accountName, setAccountName] = useState('')
  const [password, setPassword] = useState('')
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [needsCode, setNeedsCode] = useState<'email' | 'mobile' | null>(null)
  const [pendingApproval, setPendingApproval] = useState(false)
  const [loginError, setLoginError] = useState<string | null>(null)
  // Why the last status poll failed; what is on screen stays.
  const [unreachable, setUnreachable] = useState<string | null>(null)
  const [grid, setGrid] = useState<GridResponse | null>(null)
  const [gridError, setGridError] = useState<string | null>(null)
  const [gridLoading, setGridLoading] = useState(false)
  const [grouping, setGrouping] = useState(true)
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [strategyFilter, setStrategyFilter] = useState<StrategyFilter>('all')
  const [sellPrices, setSellPrices] = useState<Record<string, string>>({})
  const [detail, setDetail] = useState<GridItem | null>(null)
  const [dockOpen, setDockOpen] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const retry = async (load: () => Promise<unknown>) => {
    if (retrying) return
    setRetrying(true)
    await load()
    setRetrying(false)
  }
  const [dismissed, setDismissed] = useState({ run: 0, errors: [] as string[] })
  // Per item: what is on its way to Steam, and why the last try failed (the detail view covers the log).
  const [sending, setSending] = useState<Record<string, SellAction>>({})
  const [refused, setRefused] = useState<Record<string, string>>({})
  const clearRefused = (assetid: string) => setRefused((prev) => without(prev, assetid))
  const begin = (item: GridItem, what: SellAction) => {
    setSending((prev) => ({ ...prev, [item.assetid]: what }))
    clearRefused(item.assetid)
  }
  const end = (item: GridItem) => setSending((prev) => without(prev, item.assetid))
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [theme, setTheme] = useState<ThemeId>(() => {
    let saved: string | null = null
    try {
      saved = typeof localStorage !== 'undefined' ? localStorage.getItem('skin-hq-theme') : null
    } catch {
      /* storage unavailable — fall back to default */
    }
    return THEMES.some((t) => t.id === saved) ? (saved as ThemeId) : 'onyx'
  })
  const [page, setPage] = useState<ViewId>(() => {
    try {
      return localStorage.getItem('skin-hq-view') === 'ledger' ? 'ledger' : 'inventory'
    } catch {
      return 'inventory' // storage blocked
    }
  })
  const [log, setLog] = useState<LogLine[]>([])
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null)
  const [syncWatching, setSyncWatching] = useState(false)

  const pushLog = useCallback((kind: LogLine['kind'], text: string) => {
    setLog((prev) => [...prev.slice(-30), { kind, text }])
  }, [])

  // Without an answer the last known status stays: clearing it would close the page, and with it a form you are typing in.
  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api<AuthStatus>('/api/auth/status'))
      setUnreachable(null)
    } catch (err) {
      setUnreachable((err as Error).message)
    }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadStatus()
    }, 0)
    return () => clearTimeout(timer)
  }, [loadStatus])

  // Slow cadence while the app is open: a silently-rejected Steam session
  // flips us to logged-out on its own, no reload or manual action needed. The
  // server only re-probes when its cached result is stale, so this never
  // hammers Steam.
  useEffect(() => {
    const timer = setInterval(() => {
      void loadStatus()
    }, 30_000)
    return () => clearInterval(timer)
  }, [loadStatus])

  // Surface the moment Steam drops a session we previously had, instead of
  // just quietly showing the sign-in form.
  const prevLoggedIn = useRef<boolean | null>(null)
  useEffect(() => {
    if (status) {
      if (prevLoggedIn.current === true && !status.loggedIn) {
        pushLog('err', 'Steam session expired — sign in again')
      }
      prevLoggedIn.current = status.loggedIn
    }
  }, [status, pushLog])

  async function kickSyncAfterLogin() {
    try {
      const r = await api<{ started: boolean }>('/api/sync', { method: 'POST' })
      if (r.started) setSyncWatching(true)
    } catch (err) {
      pushLog('err', `sync: ${(err as Error).message}`)
    }
  }

  const [signingIn, setSigningIn] = useState(false)

  async function doLogin() {
    setLoginError(null)
    try {
      const res = await api<LoginResponse>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ accountName, password }),
      })
      if ('needsApproval' in res) {
        setNeedsCode(null)
        setPendingApproval(true)
        pushLog('warn', 'Approve this sign-in in your Steam Mobile app — waiting…')
        void pollApproval()
        return
      }
      if ('needsCode' in res) {
        setNeedsCode(res.guard)
        setPendingApproval(false)
        if (res.guard === 'email') {
          pushLog('warn', 'Steam Guard email with a code was sent — check your inbox and enter the code below.')
        } else {
          pushLog('warn', 'Enter the current code from your Steam Mobile app below.')
        }
        return
      }
      setNeedsCode(null)
      setPendingApproval(false)
      setPassword('')
      setTwoFactorCode('')
      setStatus({ loggedIn: true, steamid: res.steamid })
      void kickSyncAfterLogin()
      pushLog('ok', `Logged in as ${accountName}`)
    } catch (err) {
      setPendingApproval(false)
      setLoginError((err as Error).message)
      pushLog('err', `login: ${(err as Error).message}`)
    }
  }

  async function pollApproval() {
    for (let i = 0; i < 150; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      try {
        const s = await api<AuthStatus>('/api/auth/status')
        if (s.loggedIn) {
          setPendingApproval(false)
          setNeedsCode(null)
          setPassword('')
          setTwoFactorCode('')
          setStatus({ loggedIn: true, steamid: s.steamid })
          void kickSyncAfterLogin()
          pushLog('ok', 'Approved in Steam Mobile — signed in')
          return
        }
        if (!s.pendingLogin) {
          setPendingApproval(false)
          pushLog('err', 'Login ended — sign in again')
          return
        }
      } catch (err) {
        pushLog('err', `status: ${(err as Error).message}`)
      }
    }
    setPendingApproval(false)
    pushLog('err', 'Timed out waiting for approval')
  }

  async function submitCode() {
    setLoginError(null)
    try {
      const s = await api<AuthStatus>('/api/auth/guard', {
        method: 'POST',
        body: JSON.stringify({ code: twoFactorCode.trim() }),
      })
      setNeedsCode(null)
      setTwoFactorCode('')
      setPassword('')
      setStatus(s)
      void kickSyncAfterLogin()
      pushLog('ok', 'Signed in to Steam')
    } catch (err) {
      setLoginError((err as Error).message)
      pushLog('err', `code: ${(err as Error).message}`)
    }
  }

  async function doLogout(): Promise<boolean> {
    try {
      await api('/api/auth/logout', { method: 'POST' })
    } catch (err) {
      pushLog('err', `logout: ${(err as Error).message}`)
      return false
    }
    setStatus({ loggedIn: false, steamid: null })
    setNeedsCode(null)
    setPendingApproval(false)
    setPassword('')
    setTwoFactorCode('')
    setLoginError(null)
    setGrid(null)
    setGridError(null)
    setDetail(null)
    setSending({})
    setRefused({})
    pushLog('ok', 'Logged out')
    return true
  }

  // Several pollers and every action re-read the grid. Each fetch gets a
  // number and only a response newer than the last one shown is applied, so a
  // slow older response can't roll the grid back; a poll tick skips while a
  // fetch is out; and an unchanged grid keeps its object, so nothing re-renders.
  const gridFetch = useRef({ seq: 0, applied: 0, inFlight: 0 })
  const refreshGrid = useCallback(
    async (opts?: { silent?: boolean; poll?: boolean }): Promise<GridResponse | null> => {
      const f = gridFetch.current
      if (opts?.poll && f.inFlight > 0) return null
      const seq = ++f.seq
      f.inFlight++
      try {
        const g = await api<GridResponse>('/api/grid')
        if (seq < f.applied) return null
        f.applied = seq
        setGridError(null)
        setGrid((prev) => (prev && JSON.stringify(prev) === JSON.stringify(g) ? prev : g))
        return g
      } catch (err) {
        setGridError((err as Error).message)
        if (!opts?.silent) pushLog('err', `grid: ${(err as Error).message}`)
        return null
      } finally {
        f.inFlight--
      }
    },
    [pushLog],
  )

  const loadGrid = useCallback(async () => {
    const g = await refreshGrid()
    if (g) {
      setSyncStatus(null)
      lastRunCount.current = g.sync.completedRuns ?? null
    }
  }, [refreshGrid])

  const closeDetail = () => {
    if (detail) clearRefused(detail.assetid)
    setDetail(null)
  }

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem('skin-hq-theme', theme)
    } catch {
      /* storage blocked: the theme lasts until a reload */
    }
  }, [theme])

  useEffect(() => {
    try {
      localStorage.setItem('skin-hq-view', page)
    } catch {
      /* storage blocked: the page lasts until a reload */
    }
  }, [page])

  async function syncNow() {
    if (!status?.loggedIn) {
      pushLog('err', 'sync: sign in to Steam first')
      return
    }
    setGridLoading(true)
    try {
      const r = await api<{ started: boolean; sync: SyncStatus }>('/api/sync', { method: 'POST' })
      if (!r.started) {
        pushLog('warn', r.sync.blockMessage ?? 'Sync already running')
        setGridLoading(false)
        return
      }
      pushLog('ok', 'Sync started — inventory, listings, prices')
    } catch (err) {
      pushLog('err', `sync: ${(err as Error).message}`)
      setGridLoading(false)
      return
    }
    setSyncWatching(true)
  }

  // Auto-refresh the sync status while a sync is running and re-pull the grid
  // when it finishes, so prices show up without manual reloads.
  const watching = syncWatching || (grid?.sync.running ?? false)
  useEffect(() => {
    if (!watching) return
    let cancelled = false
    const tick = async () => {
      try {
        const s = await api<SyncStatus>('/api/sync/status')
        if (cancelled) return
        setSyncStatus(s)
        if (!s.running) {
          clearInterval(timer) // a slow grid load must not finish twice
          setSyncWatching(false)
          await loadGrid()
          setGridLoading(false)
          pushLog('ok', 'Sync finished')
        } else {
          await refreshGrid({ poll: true })
        }
      } catch {
        /* transient: try again next tick; the status poll says when the server is gone */
      }
    }
    void tick()
    const timer = setInterval(tick, 2000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [watching, loadGrid, refreshGrid, pushLog])

  const syncDisplay = syncStatus ?? grid?.sync ?? null
  const syncErrors = syncDisplay ? shownErrors(syncDisplay, dismissed) : []
  const oldestPrice = (grid?.items ?? []).reduce<string | null>(
    (oldest, i) => (i.pricesSyncedAt && (!oldest || i.pricesSyncedAt < oldest) ? i.pricesSyncedAt : oldest),
    null,
  )

  // A sell only exists once you approve it in the Steam Mobile app, so the item
  // sits in limbo between "Steam took the request" and "there is a listing".
  // While anything is in that window, watch the grid closely: the server
  // reconciles the pending sell against Steam's live listing set, so the badge
  // flips within seconds of the approval rather than at the next hourly sync.
  // The poll stops on its own as soon as nothing is pending.
  const awaitingCount = useMemo(() => (grid?.items ?? []).filter((i) => itemState(i) === 'awaiting').length, [grid])
  const knownPending = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (awaitingCount === 0) return undefined
    const timer = setInterval(() => {
      void refreshGrid({ silent: true, poll: true }).then((g) => {
        if (!g) return
        // Say what happened to the sell the moment it resolves, either way.
        // Without this a rejected confirmation is invisible: the badge just
        // quietly goes back to "sellable" and looks like the button did nothing.
        const r = resolvedSells(knownPending.current, g.items)
        for (const i of r.listed) pushLog('ok', `sell ${i.name}: approved in Steam Mobile — listed`)
        for (const i of r.rejected) pushLog('err', `sell ${i.name}: Steam rejected or expired it — you can list it again`)
        knownPending.current = r.awaiting
      })
    }, 2500)
    return () => clearInterval(timer)
  }, [awaitingCount, refreshGrid, pushLog])

  // Auto-sync visibility: the server runs scheduled syncs this tab didn't
  // start. Poll /api/sync/status and surface progress + refresh the grid when
  // an un-watched run finishes, so "prices synced" timestamps move on their
  // own on an always-on box.
  const lastRunCount = useRef<number | null>(null)
  useEffect(() => {
    if (!status?.loggedIn || syncWatching) return undefined
    let cancelled = false
    const tick = async () => {
      try {
        const s = await api<SyncStatus>('/api/sync/status')
        if (cancelled) return
        if (s.running) {
          setSyncStatus(s)
          await refreshGrid({ silent: true, poll: true })
        } else if (s.completedRuns != null && lastRunCount.current != null) {
          if (s.completedRuns > lastRunCount.current) {
            // A run finished while we weren't watching it — refresh the grid.
            // loadGrid() re-anchors lastRunCount from the fresh grid, so a
            // failed reload leaves the ref untouched and the next tick retries.
            setSyncStatus(null)
            await loadGrid()
            if (lastRunCount.current === s.completedRuns) pushLog('ok', 'Auto-sync finished')
          } else if (s.completedRuns < lastRunCount.current) {
            // The server restarted (in-memory counter reset): clear any stale
            // progress state and reload so timestamps match the live server.
            setSyncStatus(null)
            setDismissed({ run: 0, errors: [] })
            await loadGrid()
          }
        }
      } catch {
        /* transient — try again next tick */
      }
    }
    const timer = setInterval(tick, 30_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [status?.loggedIn, syncWatching, loadGrid, refreshGrid, pushLog])

  function fail(item: GridItem, what: SellAction, text: string) {
    pushLog('err', `${what} ${item.name}: ${text}`)
    setRefused((prev) => ({ ...prev, [item.assetid]: text }))
  }

  async function doSell(item: GridItem, retryCents?: number) {
    if (!canSell(item) || sending[item.assetid]) return
    const priceCents = retryCents ?? eurosToCents(sellPrices[item.assetid] ?? '')
    if (priceCents == null) {
      fail(item, 'sell', 'Enter a positive price in euros (e.g. 12,50 or 1234,50)')
      return
    }
    begin(item, 'sell')
    try {
      const r = await api<{ success: boolean; needs_mobile_confirmation: boolean; message?: string }>('/api/sell', {
        method: 'POST',
        body: JSON.stringify({ assetid: item.assetid, contextid: item.contextid, price: priceCents }),
      })
      // Re-read the grid immediately: the item is now committed to a sell, and
      // the card has to stop offering to sell it while Steam waits for your
      // approval. This is what was missing — the grid used to keep reporting the
      // pre-sell state until the next hourly sync.
      knownPending.current.add(item.assetid)
      await refreshGrid()
      if (r.needs_mobile_confirmation) {
        pushLog('warn', `sell ${item.name} @ ${formatEuro(priceCents)}: approve it in Steam Mobile to go live`)
      } else if (r.success) {
        pushLog('ok', `sell ${item.name} @ ${formatEuro(priceCents)}: listed`)
      } else {
        fail(item, 'sell', r.message ?? 'Steam refused the listing')
      }
    } catch (err) {
      fail(item, 'sell', (err as Error).message)
    } finally {
      end(item)
    }
  }

  // One log line per copy, with the price, so a listing that shows up later at that price can be traced.
  async function dumpDone(results: DumpResult[], name: string) {
    for (const r of results) {
      clearRefused(r.assetid)
      if (r.status === 'listed') {
        knownPending.current.add(r.assetid)
        pushLog('warn', `dump ${name} (${r.assetid}) @ ${formatEuro(r.net_cents)}, buyers pay ${formatEuro(r.bid_cents)}: approve it in Steam Mobile`)
      } else if (r.status === 'stale') pushLog('warn', `dump ${name} (${r.assetid}): not sold, the buy orders changed`)
      else pushLog(r.status === 'skipped' ? 'warn' : 'err', `dump ${name} (${r.assetid}): ${r.status}, ${r.message}`)
    }
    await refreshGrid()
  }

  // Repricing a listed item: Steam has no relist, so the server cancels the
  // listing and sells again at the new price (approved in Steam Mobile again).
  async function doRelist(item: GridItem) {
    if (!item.listing || sending[item.assetid]) return
    const priceCents = eurosToCents(sellPrices[item.assetid] ?? '')
    if (priceCents == null) {
      fail(item, 'relist', 'Enter a positive price in euros (e.g. 12,50 or 1234,50)')
      return
    }
    begin(item, 'relist')
    try {
      const r = await api<{ step: 'cancel' | 'sell'; success: boolean; needs_mobile_confirmation?: boolean; message?: string }>(
        '/api/relist',
        { method: 'POST', body: JSON.stringify({ listingid: item.listing.listingid, assetid: item.assetid, price: priceCents }) },
      )
      if (r.step === 'sell' && r.success) {
        knownPending.current.add(item.assetid)
        pushLog(
          r.needs_mobile_confirmation ? 'warn' : 'ok',
          `relist ${item.name} @ ${formatEuro(priceCents)}: old listing cancelled${r.needs_mobile_confirmation ? ', approve the new one in Steam Mobile' : ', listed'}`,
        )
      } else {
        fail(item, 'relist', r.message ?? 'Steam refused to relist it')
      }
    } catch (err) {
      fail(item, 'relist', (err as Error).message)
    } finally {
      // Also after an error: a proxy can give up while the server still finishes.
      await refreshGrid()
      end(item)
    }
  }

  async function doCancel(item: GridItem) {
    const listingid = item.listing?.listingid
    if (!listingid || sending[item.assetid]) return
    begin(item, 'cancel')
    try {
      const r = await api<{ success: boolean; message?: string }>('/api/cancel', { method: 'POST', body: JSON.stringify({ listingid }) })
      if (r.success) pushLog('ok', `cancel ${item.name}: done`)
      else fail(item, 'cancel', r.message ?? 'Steam refused to cancel the listing')
    } catch (err) {
      fail(item, 'cancel', (err as Error).message)
    } finally {
      await refreshGrid()
      end(item)
    }
  }

  const eurUsd = grid?.csfloat?.eur_usd ?? null
  const card = (item: GridItem) => <ItemCard key={item.assetid} item={item} when={cardTime(item)} eurUsd={eurUsd} onOpen={setDetail} />

  const filtering = query.trim() !== '' || statusFilter !== 'all' || strategyFilter !== 'all'
  const view = useMemo<{ groups: RarityGroup<GridItem>[] | null; items: GridItem[] | null; shown: number }>(() => {
    if (!grid) return { groups: null, items: null, shown: 0 }
    const items = filterItems(grid.items, query, statusFilter, strategyFilter)
    if (!grouping) return { groups: null, items, shown: items.length }
    return { groups: groupByRarity(items), items: null, shown: items.length }
  }, [grid, grouping, query, statusFilter, strategyFilter])

  useEffect(() => {
    // Logged-out = no inventory view at all: every inventory-related section is
    // gated on status.loggedIn, so stale counts/listings never render and the
    // grid is only (re)loaded once signed back in.
    if (!status?.loggedIn) return undefined
    const timer = setTimeout(() => {
      void loadGrid()
    }, 0)
    return () => clearTimeout(timer)
  }, [loadGrid, status?.loggedIn])

  const loginProblem = loginError && (
    <p className="hint hint-err" role="alert">
      {loginError}
    </p>
  )

  return (
    <div className="app">
      <header className="appbar">
        <h1>SkinHQ</h1>
        <nav className="view-nav" aria-label="Pages">
          {VIEWS.map((v) => (
            <button key={v.id} type="button" aria-current={page === v.id ? 'page' : undefined} onClick={() => setPage(v.id)}>
              {v.label}
            </button>
          ))}
        </nav>
        <div className="appbar-right">
          {status?.loggedIn && (
            <span className="acct" title={status.steamid ?? undefined}>
              {status.accountName ?? status.steamid}
            </span>
          )}
          {status?.loggedIn && (
            <button
              className={`btn btn-icon${gridLoading || syncDisplay?.running ? ' syncing' : ''}`}
              onClick={() => void syncNow()}
              disabled={gridLoading}
              aria-label={gridLoading ? 'Syncing…' : 'Sync now'}
              title={gridLoading ? 'Syncing…' : 'Sync now'}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5" />
              </svg>
            </button>
          )}
          <button
            className="btn btn-icon"
            onClick={() => setSettingsOpen(true)}
            aria-label="Settings"
            title="Settings"
          >
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </div>
      </header>

      <main>
      {!status && !unreachable && (
        <p className="muted" role="status">
          Loading…
        </p>
      )}
      {!status && unreachable && (
        <div className="ledger-failed" role="alert">
          <span>SkinHQ's server can't be reached: {unreachable}</span>
          <button type="button" className="btn btn-ghost btn-sm" aria-disabled={retrying} onClick={() => void retry(loadStatus)}>
            {retrying ? 'Trying…' : 'Try again'}
          </button>
        </div>
      )}

      {status && !status.loggedIn && page === 'inventory' && (
        <form
          className="card signin"
          onSubmit={(e) => {
            e.preventDefault()
            if (signingIn) return
            const pressed = document.activeElement as HTMLElement | null
            setSigningIn(true)
            void (needsCode != null ? submitCode() : doLogin()).finally(() => {
              flushSync(() => setSigningIn(false))
              // The button was disabled meanwhile, which drops the focus.
              if (document.activeElement === document.body) (pressed?.isConnected ? pressed : document.querySelector<HTMLElement>('.signin h2'))?.focus()
            })
          }}
        >
          <h2 tabIndex={-1}>Sign in to Steam</h2>
          {status.session?.state === 'dead' && <p className="hint hint-err">Steam session expired — sign in again.</p>}
          <Field
            label="Steam account name"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={accountName}
            onText={(v) => {
              setAccountName(v)
              setLoginError(null)
            }}
          />
          <Field
            label="Password"
            type="password"
            autoComplete="current-password"
            value={password}
            onText={(v) => {
              setPassword(v)
              setLoginError(null)
            }}
          />
          {needsCode != null ? (
            <>
              <p className="hint">
                {needsCode === 'email'
                  ? 'Steam sent a guard code to your email — enter it below.'
                  : 'Enter the current Steam Guard code from the Steam Mobile app.'}
              </p>
              <Field
                label="Steam Guard code"
                autoComplete="one-time-code"
                autoCapitalize="characters"
                spellCheck={false}
                autoFocus
                value={twoFactorCode}
                onText={(v) => {
                  setTwoFactorCode(v)
                  setLoginError(null)
                }}
              />
              {loginProblem}
              <button type="submit" className="btn btn-primary" disabled={signingIn || !twoFactorCode.trim()}>
                {signingIn ? 'Signing in…' : 'Sign in with code'}
              </button>
              {/* Not while Steam checks the code: the server's answer to that would never come. */}
              <button type="button" className="btn btn-ghost" disabled={signingIn} onClick={() => void doLogout()}>
                Cancel
              </button>
            </>
          ) : pendingApproval ? (
            <>
              <p className="hint">Approve the sign-in prompt in your Steam Mobile app.</p>
              <button type="submit" className="btn btn-primary" disabled>
                Waiting for approval…
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => void doLogout()}>
                Cancel
              </button>
            </>
          ) : (
            <>
              {loginProblem}
              <button type="submit" className="btn btn-primary" disabled={signingIn || !accountName || !password}>
                {signingIn ? 'Signing in…' : 'Sign in'}
              </button>
            </>
          )}
          {/* For a new user, so the styles are found; not when an old session ran out. */}
          {status.session?.state !== 'dead' && (
            <div className="signin-style">
              <h2>Pick a UI style</h2>
              <ThemePicker theme={theme} onPick={setTheme} />
              <p className="hint">You can change it later in Settings.</p>
            </div>
          )}
        </form>
      )}

      {status?.loggedIn && syncDisplay && syncErrors.length > 0 && (
        <div className="toasts">
          {syncErrors.map((e, idx) => (
            <div className="toast" key={idx}>
              <span>{e}</span>
              <button className="btn btn-icon" aria-label="Dismiss" onClick={() => setDismissed((prev) => dismissError(prev, syncDisplay, e))}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {status?.loggedIn && grid && detail && (
        <Overlay key={detail.assetid} className="modal" label={detail.name} onClose={closeDetail}>
          <DetailModal
            item={detail}
            grid={grid}
            ask={sellPrices[detail.assetid] ?? ''}
            onAsk={(text) => {
              clearRefused(detail.assetid)
              setSellPrices((prev) => ({ ...prev, [detail.assetid]: text }))
            }}
            sending={sending[detail.assetid]}
            onSell={(i, cents) => void doSell(i, cents)}
            onRelist={(i) => void doRelist(i)}
            onCancel={(i) => void doCancel(i)}
            refused={refused[detail.assetid]}
            clearRefused={() => clearRefused(detail.assetid)}
            onDumped={(r, name) => void dumpDone(r, name)}
            onSaved={() => void loadGrid()}
            onClose={closeDetail}
            refreshGrid={refreshGrid}
            log={pushLog}
          />
        </Overlay>
      )}

      {/* Your own records: they need no Steam session. */}
      {status && page === 'ledger' && (
        <LedgerPage
          onChanged={() => {
            if (status.loggedIn) void refreshGrid({ silent: true })
          }}
        />
      )}

      {status?.loggedIn && page === 'inventory' && (
        <section className="workspace">
        {grid?.csfloat && <CsfloatTodoBanner todo={grid.csfloat.todo} />}
        <div className="grid-head">
          <div>
            <h2 tabIndex={-1}>Inventory</h2>
            <p className="muted counts" aria-live="polite">
              {grid && `${grid.counts.inventory} owned · ${grid.counts.marketable} marketable · ${grid.counts.listed} listed`}
              {!!grid?.counts.csfloat_listed && ` · ${grid.counts.csfloat_listed} on CSFloat`}
              {awaitingCount > 0 && ` · ${awaitingCount} awaiting approval`}
              {!!grid && grid.counts.inventory > grid.counts.marketable && ` · ${grid.counts.inventory - grid.counts.marketable} locked`}
              {filtering && ` · ${view.shown} shown`}
            </p>
            {grid?.portfolio && <PortfolioBar p={grid.portfolio} />}
          </div>
          <div className="head-tools">
            <input
              type="search"
              className="grid-search"
              placeholder="Search name, wear, sticker…"
              aria-label="Search the inventory"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setQuery('')
              }}
            />
            <select
              className="grid-status"
              aria-label="Show items that are"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
            >
              {STATUS_FILTERS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
            <select
              className="grid-status"
              aria-label="Show items with strategy"
              value={strategyFilter}
              onChange={(e) => setStrategyFilter(e.target.value as StrategyFilter)}
            >
              {STRATEGY_FILTERS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
            <button className="btn btn-ghost" onClick={() => setGrouping((v) => !v)}>
              {grouping ? 'Flat list' : 'Group by rarity'}
            </button>
          </div>
        </div>
        {!grid && !gridError && (
          <p className="muted" role="status">
            Loading your inventory…
          </p>
        )}
        {!grid && gridError && (
          <div className="ledger-failed" role="alert">
            <span>Your inventory could not be loaded: {gridError}</span>
            <button type="button" className="btn btn-ghost btn-sm" aria-disabled={retrying} onClick={() => void retry(loadGrid)}>
              {retrying ? 'Trying…' : 'Try again'}
            </button>
          </div>
        )}
        {grid && grid.items.length === 0 && (
          <p className="muted">Nothing sellable yet. Hit the sync button at the top to pull your inventory and market prices.</p>
        )}
        {grid && grid.items.length > 0 && view.shown === 0 && !filtering && (
          <p className="muted">
            Everything you own is still locked.{' '}
            <button className="btn btn-ghost btn-sm" onClick={() => setStatusFilter('restricted')}>
              Show locked items
            </button>
          </p>
        )}
        {grid && grid.items.length > 0 && view.shown === 0 && filtering && (
          <p className="muted">
            Nothing matches.{' '}
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setQuery('')
                setStatusFilter('all')
                setStrategyFilter('all')
              }}
            >
              Clear filters
            </button>
          </p>
        )}
        {view?.groups ? (
          view.groups.map((group) => (
            <div className="group" key={group.key}>
              <div className="group-head">
                <span className="group-name">{group.label}</span>
                <span className="group-count">{group.items.length}</span>
              </div>
              <div className="cards">{group.items.map(card)}</div>
            </div>
          ))
        ) : grid && grid.items.length > 0 ? (
          <div className="cards">{(view?.items ?? grid.items).map(card)}</div>
        ) : null}
      </section>
      )}

      </main>

      <footer className="footbar">
        {status?.loggedIn && syncDisplay?.running && (
          <span className="chip prog">
            {syncDisplay.phase}
            {(syncDisplay.phase === 'prices' || syncDisplay.phase === 'sales') && syncDisplay.total > 0 ? ` ${syncDisplay.current}/${syncDisplay.total}` : '…'}
          </span>
        )}
        {status?.loggedIn && !syncDisplay?.running && syncDisplay?.last.prices && (
          <span>
            {/* A sync skips prices that are still fresh, so the oldest price can predate the last sync. */}
            synced {relTime(syncDisplay.last.prices)}
            {oldestPrice && ` · oldest price ${relTime(oldestPrice)}`}
          </span>
        )}
        {status && unreachable && (
          <span className="chip chip-warn" role="status">
            SkinHQ's server can't be reached
          </span>
        )}
        {status?.loggedIn && status.session?.state === 'throttled' && (
          <span className="chip chip-warn" title="Steam is rate-limiting this session: the sync may be delayed">
            Steam rate limit
          </span>
        )}
        <button
          className="btn btn-ghost btn-sm foot-activity"
          aria-expanded={dockOpen && log.length > 0}
          disabled={log.length === 0}
          onClick={() => setDockOpen((v) => !v)}
        >
          Activity <span className="group-count">{log.length}</span>
        </button>
        {dockOpen && log.length > 0 && (
          <aside className="dock" aria-label="Activity">
            <ul>
              {[...log].reverse().map((line, i) => (
                <li key={i} className={line.kind}>
                  {line.text}
                </li>
              ))}
            </ul>
          </aside>
        )}
      </footer>

      {settingsOpen && (
        <Overlay className="settings-overlay" label="Settings" onClose={() => setSettingsOpen(false)}>
          <div className="settings-card">
            <button className="btn btn-icon card-close" aria-label="Close settings" onClick={() => setSettingsOpen(false)}>
              ×
            </button>

            <div className="settings-brand">
              <span className="settings-logo" aria-hidden="true" />
              <h2 tabIndex={-1}>SkinHQ</h2>
              <p className="settings-sub">CS2 listing workspace · local &amp; single-user</p>
            </div>

            {status?.loggedIn && (
              <section className="settings-sec">
                <span className="settings-heading">Account</span>
                <div className="settings-row">
                  <span className="mono muted">
                    {status.accountName ?? 'Signed in'}
                    {status.steamid ? ` · ${status.steamid}` : ''}
                  </span>
                  <button className="btn btn-ghost" onClick={() => void doLogout().then((ok) => { if (ok) setSettingsOpen(false) })}>
                    Log out
                  </button>
                </div>
              </section>
            )}

            <section className="settings-sec">
              <span className="settings-heading">UI style</span>
              <ThemePicker theme={theme} onPick={setTheme} />
            </section>

            {status?.loggedIn && syncDisplay && (
              <section className="settings-sec">
                <span className="settings-heading">Sync</span>
                <div className="settings-row">
                  <span className="muted">
                    {syncDisplay.autoSyncMin ? formatAutoSyncMin(syncDisplay.autoSyncMin) : 'Auto-sync is off'}. Set SYNC_INTERVAL_MIN on the
                    server to change it.
                  </span>
                </div>
              </section>
            )}

            {status?.providers && (
              <section className="settings-sec">
                <span className="settings-heading">Price sources</span>
                <div className="settings-row">
                  <span className="muted">
                    {status.providers.map((p) => VENUE_LABEL[p as Venue] ?? p).join(', ')}.
                    {!status.providers.includes('csfloat') && ` ${CSFLOAT_OFF}`}
                  </span>
                </div>
              </section>
            )}

            <section className="settings-sec">
              <span className="settings-heading">About</span>
              <dl className="settings-about">
                <dt>Build</dt>
                <dd>
                  {__BUILD_SHA__ === 'dev' ? (
                    'development build'
                  ) : (
                    <>
                      <a href={`https://github.com/${__REPO__}/commit/${__BUILD_SHA__}`} target="_blank" rel="noopener noreferrer">
                        {__BUILD_SHA__.slice(0, 7)}
                      </a>
                      {__BUILD_TIME__
                        ? ` · ${formatMoment(__BUILD_TIME__)}`
                        : null}
                    </>
                  )}
                </dd>
                <dt>Source</dt>
                <dd>
                  <a href={`https://github.com/${__REPO__}`} target="_blank" rel="noopener noreferrer">
                    {__REPO__}
                  </a>
                </dd>
                <dt>Feedback</dt>
                <dd>
                  <a href={`https://github.com/${__REPO__}/issues/new?template=bug.yml&version=${__BUILD_SHA__}`} target="_blank" rel="noopener noreferrer">
                    Report an issue
                  </a>
                </dd>
                <dt>Made by</dt>
                <dd>
                  <a href={`https://github.com/${__REPO__.split('/')[0]}`} target="_blank" rel="noopener noreferrer">
                    {__REPO__.split('/')[0]}
                  </a>
                </dd>
                <dt>License</dt>
                <dd>
                  {__LICENSE__ ? (
                    <a href={`https://github.com/${__REPO__}/blob/main/LICENSE`} target="_blank" rel="noopener noreferrer">
                      {__LICENSE__}
                    </a>
                  ) : (
                    'not chosen yet'
                  )}
                </dd>
              </dl>
            </section>
          </div>
        </Overlay>
      )}
    </div>
  )
}