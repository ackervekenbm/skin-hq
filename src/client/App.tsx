// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  baseName,
  centsToEuros,
  eurosToCents,
  formatAmount,
  formatAutoSyncMin,
  formatClock,
  formatEuro,
  formatFloat,
  formatGridPrice,
  formatUnlock,
  formatUsd,
  isStatTrak,
  parseStickers,
  quickPrices,
  relTime,
  wearOf,
  type GridPrice,
  type StickerRef,
} from './format'
import { Clock } from './Clock'
import { api } from './api'
import { PortfolioBar, type PortfolioSummary } from './PortfolioBar'
import { PriceTable } from './PriceTable'
import { SoldLine } from './SoldLine'
import { SoldTable } from './SoldTable'
import type { SoldReference } from '../shared/sold'
import { PurchaseEditor, type Purchase } from './PurchaseEditor'
import { PurchaseImport } from './PurchaseImport'
import { DumpDialog } from './DumpDialog'
import { DUMP_MAX, type DumpResult } from '../shared/dump'
import { filterItems, STATUS_FILTERS, STRATEGY_FILTERS, type StatusFilter, type StrategyFilter } from './filter'
import { StrategyPicker } from './StrategyPicker'
import { StrategyNote, StrategyTags } from './StrategyNote'
import type { PremiumGap, Strategy, TraderSuggestion } from '../shared/strategy'
import { bestFromPrices, steamBuyerPriceFromSeller, VENUE_LABEL, type BestCashOut, type Venue } from '../shared/fees'
import { groupByRarity, type RarityGroup } from './grouping'
import { canCancel, canSell, itemState, ITEM_STATE_LABEL, resolvedSells, stateTone, type PendingView } from './itemState'
import { CsfloatBox, CsfloatTodoBanner, type CsfloatInfo, type CsfloatItemState } from './Csfloat'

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

interface GridItem {
  assetid: string
  contextid: string
  name: string
  market_hash_name: string
  icon_url: string
  marketable: boolean
  marketable_restriction?: string | null
  unlocks_at?: string | null
  rarity: { internal_name: string | null; name: string | null; rank: number } | null
  own: { float_value: number; paint_seed: number; stickers: string | null } | null
  prices: Record<string, GridPrice>
  listing: { listingid: string; price_cents: number | null } | null
  pending: PendingView | null
  pricesSyncedAt: string | null
  purchase?: Purchase | null
  sold?: SoldReference | null
  csfloat?: CsfloatItemState | null
  strategy?: Strategy | null
  strategy_scope?: 'asset' | 'name' | null
  dump_candidate?: boolean
  suggestion?: TraderSuggestion | null
  premium_gap?: PremiumGap | null
}

interface SyncStatus {
  running: boolean
  startedAt: string | null
  phase: 'idle' | 'inventory' | 'listings' | 'prices' | 'sales'
  current: number
  total: number
  last: { inventory: string | null; listings: string | null; prices: string | null; sales?: string | null }
  errors: string[]
  blockMessage?: string | null
  completedRuns?: number
  autoSyncMin?: number | null
}

interface GridResponse {
  refreshedAt: string | null
  counts: { inventory: number; marketable: number; listed: number; pending: number; csfloat_listed?: number }
  sync: SyncStatus
  items: GridItem[]
  providers: string[]
  portfolio?: PortfolioSummary
  /** Selling on CSFloat; null without CSFLOAT_API_KEY. */
  csfloat?: CsfloatInfo | null
}

const money = (cents: number | null | undefined): string | null => (cents != null ? formatAmount(cents) : null)

const CSFLOAT_OFF = 'CSFloat is off: set CSFLOAT_API_KEY to add its prices (see docs/deploy/operations.md).'

/** "CSFloat nets 4.2% more than Steam." for the detail view; null with a single venue. */
function verdictText(best: BestCashOut | null): string | null {
  if (!best?.runnerUp || best.deltaPercent == null) return null
  const wallet = best.venue === 'steam' || best.runnerUp === 'steam' ? ' (before wallet-vs-cash trade-offs)' : ''
  return best.deltaPercent === 0
    ? `${VENUE_LABEL[best.venue]} and ${VENUE_LABEL[best.runnerUp]} net the same${wallet}.`
    : `${VENUE_LABEL[best.venue]} nets ${best.deltaPercent.toFixed(1)}% more than ${VENUE_LABEL[best.runnerUp]}${wallet}.`
}

interface CompareSide {
  provider: Venue
  lowest_cents: number | null
  net_cents: number | null
  median_cents: number | null
  volume: number | null
  sell_count: number | null
  buy_count: number | null
  highest_buy_cents: number | null
  float_value: number | null
  paint_seed: number | null
  stickers: StickerRef[] | null
  error?: string
  fetched_at: string | null
}

interface CompareRow {
  hash: string
  name: string
  icon_url: string
  listed: boolean
  listing_price_cents: number | null
  steam: CompareSide
  csfloat: CompareSide | null
  skinport: CompareSide | null
  best: BestCashOut | null
}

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

export default function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null)
  const [accountName, setAccountName] = useState('')
  const [password, setPassword] = useState('')
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [needsCode, setNeedsCode] = useState<'email' | 'mobile' | null>(null)
  const [pendingApproval, setPendingApproval] = useState(false)
  const [loginError, setLoginError] = useState<string | null>(null)
  const [grid, setGrid] = useState<GridResponse | null>(null)
  const [gridLoading, setGridLoading] = useState(false)
  const [grouping, setGrouping] = useState(true)
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [strategyFilter, setStrategyFilter] = useState<StrategyFilter>('all')
  const [sellPrices, setSellPrices] = useState<Record<string, string>>({})
  const [compare, setCompare] = useState<CompareRow | null>(null)
  const [compareLoading, setCompareLoading] = useState(false)
  const [detail, setDetail] = useState<GridItem | null>(null)
  const [dockOpen, setDockOpen] = useState(false)
  const [dismissedErrors, setDismissedErrors] = useState<string[]>([])
  const [sellingIds, setSellingIds] = useState<string[]>([])
  // The copies the Dump box in the detail view is selling, or null when it is closed.
  const [dumpIds, setDumpIds] = useState<string[] | null>(null)
  const [venue, setVenue] = useState<'steam' | 'csfloat'>('steam')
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
  const [log, setLog] = useState<LogLine[]>([])
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null)
  const [syncWatching, setSyncWatching] = useState(false)

  const pushLog = useCallback((kind: LogLine['kind'], text: string) => {
    setLog((prev) => [...prev.slice(-30), { kind, text }])
  }, [])

  const fetchStatus = useCallback(async (): Promise<AuthStatus | null> => {
    try {
      return await api<AuthStatus>('/api/auth/status')
    } catch (err) {
      pushLog('err', `status: ${(err as Error).message}`)
      return null
    }
  }, [pushLog])

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchStatus().then(setStatus)
    }, 0)
    return () => clearTimeout(timer)
  }, [fetchStatus])

  // Slow cadence while the app is open: a silently-rejected Steam session
  // flips us to logged-out on its own, no reload or manual action needed. The
  // server only re-probes when its cached result is stale, so this never
  // hammers Steam.
  useEffect(() => {
    const timer = setInterval(() => {
      void fetchStatus().then(setStatus)
    }, 30_000)
    return () => clearInterval(timer)
  }, [fetchStatus])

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
    setDetail(null)
    setCompare(null)
    setDismissedErrors([])
    setSellingIds([])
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
        setGrid((prev) => (prev && JSON.stringify(prev) === JSON.stringify(g) ? prev : g))
        return g
      } catch (err) {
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

  const loadCompare = useCallback(
    async (hash: string) => {
      setCompareLoading(true)
      try {
        const r = await api<{ compare: CompareRow | null }>(`/api/compare?hash=${encodeURIComponent(hash)}`)
        setCompare(r.compare)
      } catch (err) {
        pushLog('err', `compare: ${(err as Error).message}`)
      } finally {
        setCompareLoading(false)
      }
    },
    [pushLog],
  )

  function openDetail(item: GridItem) {
    setCompare(null)
    setVenue('steam')
    setDetail(item)
    setDumpIds(null)
    openHash.current = item.market_hash_name
    void loadCompare(item.market_hash_name)
  }

  const closeDetail = useCallback(() => {
    setDetail(null)
    setCompare(null)
    openHash.current = null
  }, [])

  // Which item the detail view shows, so a refresh that finishes after you
  // moved on doesn't paint its prices into another item.
  const openHash = useRef<string | null>(null)
  const [refreshingPrices, setRefreshingPrices] = useState(false)
  // Bumped after every manual refresh so the detail view's sold table fetches again.
  const [soldRev, setSoldRev] = useState(0)
  async function refreshItemPrices(item: GridItem) {
    setRefreshingPrices(true)
    try {
      const r = await api<{ compare: CompareRow | null; errors: string[] }>('/api/price/refresh', {
        method: 'POST',
        body: JSON.stringify({ hash: item.market_hash_name }),
      })
      if (openHash.current === item.market_hash_name) setCompare(r.compare)
      for (const e of r.errors) pushLog('warn', `prices ${item.name}: ${e}`)
      if (r.errors.length === 0) pushLog('ok', `prices ${item.name}: refreshed`)
      await refreshGrid({ silent: true })
    } catch (err) {
      pushLog('err', `prices ${item.name}: ${(err as Error).message}`)
    } finally {
      setRefreshingPrices(false)
      setSoldRev((n) => n + 1)
    }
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
    if (!detail && !settingsOpen) return undefined
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeDetail()
        setSettingsOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detail, settingsOpen, closeDetail])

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
      } catch (err) {
        pushLog('err', `sync status: ${(err as Error).message}`)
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

  async function doSell(item: GridItem, retryCents?: number) {
    if (!canSell(item) || sellingIds.includes(item.assetid)) return
    const priceCents = retryCents ?? eurosToCents(sellPrices[item.assetid] ?? '')
    if (priceCents == null) {
      pushLog('err', `sell ${item.name}: enter a positive price in euros (e.g. 12,50 or 1234,50)`)
      return
    }
    setSellingIds((prev) => [...prev, item.assetid])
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
        pushLog('err', `sell ${item.name}: ${r.message ?? 'Steam refused the listing'}`)
      }
    } catch (err) {
      pushLog('err', `sell ${item.name}: ${(err as Error).message}`)
    } finally {
      setSellingIds((prev) => prev.filter((id) => id !== item.assetid))
    }
  }

  // One log line per copy, with the price, so a listing that shows up later at that price can be traced.
  async function dumpDone(results: DumpResult[], name: string) {
    for (const r of results) {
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
    if (!item.listing || sellingIds.includes(item.assetid)) return
    const priceCents = eurosToCents(sellPrices[item.assetid] ?? '')
    if (priceCents == null) {
      pushLog('err', `relist ${item.name}: enter a positive price in euros (e.g. 12,50 or 1234,50)`)
      return
    }
    setSellingIds((prev) => [...prev, item.assetid])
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
        pushLog('err', `relist ${item.name}: ${r.message ?? 'failed'}`)
      }
      await refreshGrid()
    } catch (err) {
      pushLog('err', `relist ${item.name}: ${(err as Error).message}`)
    } finally {
      setSellingIds((prev) => prev.filter((id) => id !== item.assetid))
    }
  }

  async function doCancel(listingid: string) {
    try {
      const r = await api<{ success: boolean }>('/api/cancel', { method: 'POST', body: JSON.stringify({ listingid }) })
      pushLog(r.success ? 'ok' : 'err', `cancel ${listingid}: ${r.success ? 'done' : 'failed'}`)
      if (r.success) await loadGrid()
    } catch (err) {
      pushLog('err', `cancel: ${(err as Error).message}`)
    }
  }

  function marketIcon(item: GridItem): string {
    if (!item.icon_url) return ''
    return `https://community.cloudflare.steamstatic.com/economy/image/${item.icon_url}`
  }

  const renderCard = (item: GridItem) => {
    const wear = wearOf(item.market_hash_name)
    const st = isStatTrak(item.name, item.market_hash_name)
    const state = itemState(item)
    const steam = item.prices.steam
    const csfloat = item.prices.csfloat
    const skinport = item.prices.skinport
    const best = bestFromPrices(item.prices)
    const stickers = parseStickers(csfloat?.stickers)
    const ownStickersRaw = item.own
      ? (() => {
          try {
            return JSON.parse(item.own.stickers ?? 'null')
          } catch {
            return null
          }
        })()
      : null
    const ownStickerCount =
      ownStickersRaw && Array.isArray(ownStickersRaw.stickers) ? ownStickersRaw.stickers.length : 0
    const stickerCount = item.own ? ownStickerCount : stickers.length
    const isCharm = /^charm \|/i.test(item.name) || /^charm \|/i.test(item.market_hash_name)
    const charmPattern = ownStickersRaw?.keychains?.length ? ownStickersRaw.keychains[0].pattern : null
    const ownStickersArr =
      ownStickersRaw && Array.isArray(ownStickersRaw.stickers)
        ? (ownStickersRaw.stickers as Array<{ stickerId: number; slot: number; wear?: number; name?: string | null; image?: string | null }>)
        : []
    const ownKeychainsArr =
      ownStickersRaw && Array.isArray(ownStickersRaw.keychains)
        ? (ownStickersRaw.keychains as Array<{
            stickerId: number
            slot: number
            pattern?: number
            name?: string | null
            image?: string | null
            steam_cents?: number | null
            csfloat_cents?: number | null
            steam_median_cents?: number | null
            steam_buy_cents?: number | null
            steam_buy_count?: number | null
            steam_volume?: number | null
          }>)
        : []
    const showFloat = isCharm ? false : item.own ? item.own.float_value != null : csfloat?.float_value != null
    const showSeed = isCharm ? false : item.own ? item.own.paint_seed != null : csfloat?.paint_seed != null
    const showIdentity = isCharm || showFloat || showSeed
    return (
      <article className="item-card" key={item.assetid}>
        <div className="c-head">
          <h3 className="c-title">
            {baseName(item.name)}
            {st && <span className="stat-badge">StatTrak</span>}
          </h3>
          <StrategyTags item={item} />
        </div>

        <div className="c-body">
          <div className="c-id">
            <div className="c-img">
              <img src={marketIcon(item)} alt="" loading="lazy" />
            </div>
            {showIdentity && (
              <div className="c-float">
                {wear && <span className="wear-badge">{wear}</span>}
                {isCharm ? (
                  <div className="c-frow">
                    <span className="k">Pattern</span>
                    <span className="fv own-float">{charmPattern ?? '—'}</span>
                  </div>
                ) : (
                  <>
                    {showFloat && (
                      <div className="c-frow">
                        <span className="k">Float</span>
                        <span className={`fv${item.own ? ' own-float' : ''}`}>
                          {item.own ? formatFloat(item.own.float_value) : formatFloat(csfloat?.float_value)}
                        </span>
                      </div>
                    )}
                    {showSeed && (
                      <div className="c-frow">
                        <span className="k">Seed</span>
                        <span className="fv">{item.own ? item.own.paint_seed ?? '—' : csfloat?.paint_seed ?? '—'}</span>
                      </div>
                    )}
                  </>
                )}
                {stickerCount > 0 && <span className="vol">{stickerCount} sticker{stickerCount > 1 ? 's' : ''}</span>}
              </div>
            )}
          </div>

          <div className="c-prices">
            <section className="c-sec">
              <h4>Steam</h4>
              <div className="c-row">
                <span className="k" title="Current lowest listed price">
                  Floor
                </span>
                <span className="v price">{formatGridPrice(steam)}</span>
              </div>
              {(steam?.median_cents != null || steam?.volume != null) && (
                <div className="c-row sub">
                  <span className="k" title="Median of Steam sales in the last 24 h, all floats">
                    Median
                  </span>
                  <span className="v price">{steam?.median_cents != null ? formatAmount(steam.median_cents) : '—'}</span>
                  {steam?.volume != null && <span className="vol">×{steam.volume}</span>}
                </div>
              )}
              {steam?.highest_buy_cents != null && (
                <div className="c-row sub">
                  <span className="k" title="Best current buy offer">
                    Buy depth
                  </span>
                  <span className="v">{formatAmount(steam.highest_buy_cents)}</span>
                  {steam?.buy_count != null && <span className="vol">×{steam.buy_count}</span>}
                </div>
              )}
            </section>
            <section className="c-sec">
              <h4>Other markets</h4>
              <div className="c-row">
                <span className="k">CSFloat</span>
                <span className="v price">{formatGridPrice(csfloat)}</span>
              </div>
              <div className="c-row">
                <span className="k">Skinport</span>
                <span className="v price">{formatGridPrice(skinport)}</span>
              </div>
              {best?.runnerUp && (
                <div className="c-row sub c-best">
                  <span className="k" title="Most you'd receive after each market's seller fee (Steam pays out wallet money)">
                    Best net
                  </span>
                  <span className="v">
                    {formatAmount(best.net_cents)} · {VENUE_LABEL[best.venue]}
                  </span>
                </div>
              )}
              <SoldLine sold={item.sold} />
            </section>
          </div>
        </div>

        {!isCharm && (ownStickersArr.length > 0 || ownKeychainsArr.length > 0) && (
          <div className="c-subrows">
            <span className="c-subrows-label">Attached</span>
            {ownKeychainsArr.map((k, i) => (
              <div className="c-subrow" key={`ck-${k.stickerId}-${i}`}>
                <div className="sub-head">
                  <span className="sub-name">Charm | {k.name ?? `#${k.stickerId}`}</span>
                </div>
                <div className="sub-body">
                  <div className="c-id">
                    <div className="c-img">{k.image && <img src={k.image} alt="" loading="lazy" />}</div>
                    <div className="c-float">
                      <div className="c-frow">
                        <span className="k">Pattern</span>
                        <span className="fv own-float">{k.pattern ?? '—'}</span>
                      </div>
                    </div>
                  </div>
                  <section className="c-sec">
                    <h4>Steam</h4>
                    <div className="c-row">
                      <span className="k" title="Current lowest listed price">
                        Floor
                      </span>
                      <span className="v price">{k.steam_cents != null ? formatAmount(k.steam_cents) : '—'}</span>
                    </div>
                    {(k.steam_median_cents != null || k.steam_volume != null) && (
                      <div className="c-row sub">
                        <span className="k" title="Median of sales in the last 24h">
                          Median
                        </span>
                        <span className="v price">
                          {k.steam_median_cents != null ? formatAmount(k.steam_median_cents) : '—'}
                        </span>
                        {k.steam_volume != null && <span className="vol">×{k.steam_volume}</span>}
                      </div>
                    )}
                    {k.steam_buy_cents != null && (
                      <div className="c-row sub">
                        <span className="k" title="Best current buy offer">
                          Buy depth
                        </span>
                        <span className="v">{formatAmount(k.steam_buy_cents)}</span>
                        {k.steam_buy_count != null && <span className="vol">×{k.steam_buy_count}</span>}
                      </div>
                    )}
                  </section>
                  <section className="c-sec">
                    <h4>CSFloat</h4>
                    <div className="c-row">
                      <span className="k">Floor</span>
                      <span className="v price">{k.csfloat_cents != null ? formatAmount(k.csfloat_cents) : '—'}</span>
                    </div>
                  </section>
                </div>
              </div>
            ))}
            {ownStickersArr.map((s, i) => (
              <div className="c-subrow" key={`cs-${s.stickerId}-${i}`}>
                <div className="sub-head">
                  <span className="sub-name">Sticker | {s.name ?? `#${s.stickerId}`}</span>
                </div>
                <div className="sub-body sub-body--narrow">
                  <div className="c-id">
                    <div className="c-img">{s.image && <img src={s.image} alt="" loading="lazy" />}</div>
                    <div className="c-float">
                      <div className="c-frow">
                        <span className="k">Slot</span>
                        <span className="fv">{s.slot}</span>
                      </div>
                      {s.wear != null && s.wear > 0 && (
                        <div className="c-frow">
                          <span className="k">Wear</span>
                          <span className="fv">worn</span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="c-foot">
          <p
            className="muted c-synced"
            title={item.pricesSyncedAt ? `Prices synced ${new Date(item.pricesSyncedAt).toLocaleString()}` : 'No price snapshots yet'}
          >
            {state === 'awaiting' ? (
              <span className="pending-note" title="Steam is holding this sell until you approve it in the Steam Mobile app">
                Approve in Steam Mobile
                {item.pending && <Clock>{(now) => ` · ${formatClock(now - new Date(item.pending!.created_at).getTime())}`}</Clock>}
              </span>
            ) : state === 'restricted' ? (
              <span title={item.unlocks_at ? `Sellable from ${new Date(item.unlocks_at).toLocaleString()}` : undefined}>
                unlocks {item.unlocks_at ? formatUnlock(item.unlocks_at) : 'later'}
              </span>
            ) : (
              `prices synced ${item.pricesSyncedAt != null ? relTime(item.pricesSyncedAt) : 'never'}`
            )}
          </p>
          <div className="c-foot-right">
            <span className={`badge${stateTone(state)}`}>
              {state === 'csfloat_listed' && item.csfloat
                ? `CSFloat · ${formatUsd(item.csfloat.price_usd_cents)}${grid?.csfloat ? ` (≈ ${formatEuro(Math.round(item.csfloat.price_usd_cents / grid.csfloat.eur_usd))})` : ''}`
                : ITEM_STATE_LABEL[state]}
            </span>
            <button className="btn btn-primary" onClick={() => openDetail(item)}>
              {state === 'csfloat_sold'
                ? 'Deliver'
                : state === 'listed' || state === 'awaiting' || state.startsWith('csfloat_')
                ? 'Manage listing'
                : state === 'rejected'
                  ? 'Try again'
                  : state === 'restricted'
                    ? 'Details'
                    : 'Sell'}
            </button>
          </div>
        </div>
      </article>
    )
  }

  const renderDetailModal = (item: GridItem) => {
    const current = grid?.items.find((i) => i.assetid === item.assetid) ?? item
    const state = itemState(current)
    const sellable = canSell(current)
    const listed = canCancel(current) && current.listing != null
    const priceable = sellable || listed
    const submit = () => void (listed ? doRelist(current) : doSell(current))
    const onCsfloat = state.startsWith('csfloat_')
    const shownVenue = onCsfloat ? 'csfloat' : sellable ? venue : 'steam'
    const steamBox = shownVenue === 'steam'
    const chips = quickPrices(current.prices.steam)
    const typedAsk = eurosToCents(sellPrices[current.assetid] ?? '')
    const wear = wearOf(item.market_hash_name)
    const st = isStatTrak(item.name, item.market_hash_name)
    const isCharm = /^charm \|/i.test(item.name) || /^charm \|/i.test(item.market_hash_name)
    const idParts: string[] = []
    if (!isCharm) {
      if (item.own?.float_value != null) idParts.push(`Float ${formatFloat(item.own.float_value)}`)
      if (item.own?.paint_seed != null) idParts.push(`Seed ${item.own.paint_seed}`)
    }
    let stickerCount = 0
    try {
      const own = item.own?.stickers ? (JSON.parse(item.own.stickers) as { stickers?: unknown[] }) : null
      if (own && Array.isArray(own.stickers)) stickerCount = own.stickers.length
    } catch {
      /* ignore malformed sticker payloads */
    }
    if (stickerCount === 0) stickerCount = parseStickers(item.prices.csfloat?.stickers).length
    return (
      <div className="modal-panel" role="dialog" aria-modal="true" aria-label={item.name} onClick={(e) => e.stopPropagation()}>
        <div className="detail-head">
          <div className="detail-img">
            <img src={marketIcon(item)} alt="" loading="lazy" />
          </div>
          <div className="detail-title">
            <h2>{item.name}</h2>
            <div className="detail-meta">
              {wear && <span className="wear-badge">{wear}</span>}
              {st && <span className="stat-badge">StatTrak</span>}
              {item.rarity?.name && <span className="badge">{item.rarity.name}</span>}
            </div>
            <p className="muted mono">{item.market_hash_name}</p>
            {(idParts.length > 0 || stickerCount > 0) && (
              <p className="muted detail-id">
                {idParts.join(' · ')}
                {stickerCount > 0 && `${idParts.length > 0 ? ' · ' : ''}${stickerCount} sticker${stickerCount > 1 ? 's' : ''} attached`}
              </p>
            )}
            {(() => {
              const copies = (grid?.items ?? []).filter((i) => i.market_hash_name === current.market_hash_name)
              return (
                <StrategyPicker
                  key={current.assetid}
                  assetid={current.assetid}
                  strategy={current.strategy ?? null}
                  scope={current.strategy_scope ?? null}
                  copies={copies.length}
                  overrides={copies.filter((i) => i.strategy_scope === 'asset').length}
                  onSaved={() => void loadGrid()}
                />
              )
            })()}
          </div>
          <button className="btn btn-icon modal-close" aria-label="Close" onClick={closeDetail}>
            ×
          </button>
        </div>

        <div className="detail-body">
          <PurchaseEditor key={current.assetid} item={current} onSaved={() => void loadGrid()} />
          <div className="detail-refresh">
            <span className="muted">
              {compare?.steam.fetched_at ? `Prices from ${relTime(compare.steam.fetched_at)}` : 'No prices fetched yet'}
            </span>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => void refreshItemPrices(item)}
              disabled={refreshingPrices}
              title="Fetch this item's prices from every price source now"
            >
              {refreshingPrices ? 'Refreshing…' : 'Refresh prices'}
            </button>
          </div>
          {!compare ? (
            <p className="muted">{compareLoading ? 'Loading prices…' : 'No price data for this item yet.'}</p>
          ) : (
            <>
              {verdictText(compare.best) && <p className="verdict">{verdictText(compare.best)}</p>}
              <div className="compare-cols">
                <PriceTable
                  title={`Steam (${compare.listed ? 'listed' : 'not listed'})`}
                  rows={[
                    ['Floor (buyer pays)', money(compare.steam.lowest_cents)],
                    ['Volume 24h', compare.steam.volume],
                    ['Top buy order', money(compare.steam.highest_buy_cents)],
                    ['Buy order quantity', compare.steam.buy_count],
                  ]}
                  net={['Net after ~15% fee', compare.steam.net_cents]}
                  error={compare.steam.error}
                />
                <PriceTable
                  title="CSFloat cash-out"
                  rows={[
                    ['Floor (buyer pays)', money(compare.csfloat?.lowest_cents)],
                    [<span title="Fetched with the Refresh prices button only">Top buy order (on refresh)</span>, money(compare.csfloat?.highest_buy_cents)],
                    ['Float ref', formatFloat(compare.csfloat?.float_value)],
                    ['Paint seed', compare.csfloat?.paint_seed],
                    ['Stickers', compare.csfloat?.stickers?.map((s) => (s.slot > 0 ? `[${s.slot}] ` : '') + s.name).join(', ') || null],
                  ]}
                  net={['Net after 2% fee', compare.csfloat?.net_cents ?? null]}
                  error={compare.csfloat?.error}
                  empty={compare.csfloat ? undefined : grid && !grid.providers.includes('csfloat') ? CSFLOAT_OFF : 'No CSFloat data synced for this item yet.'}
                />
                <PriceTable
                  title="Skinport cash-out"
                  rows={[
                    ['Floor (buyer pays)', money(compare.skinport?.lowest_cents)],
                    ['Listings', compare.skinport?.sell_count],
                    ['Median price', money(compare.skinport?.median_cents)],
                  ]}
                  net={['Net after 8% fee', compare.skinport?.net_cents ?? null]}
                  error={compare.skinport?.error}
                  empty={compare.skinport ? undefined : 'No Skinport data synced for this item yet.'}
                />
              </div>
              <p className="muted footnote">
                All prices in EUR; CSFloat converted from USD at the ECB daily rate (or FX_EUR_USD while it can't be fetched).
                Steam proceeds stay in your wallet (not cash); CSFloat and Skinport pay out cash.
              </p>
            </>
          )}
          <SoldTable
            key={`${current.assetid}-${soldRev}`}
            assetid={current.assetid}
            empty={grid && !grid.providers.includes('csfloat') ? CSFLOAT_OFF : 'No sales recorded yet.'}
          />
        </div>

        <div className="modal-sell">
          <div className="c-status">
            <span className={`badge${stateTone(state)}`}>{ITEM_STATE_LABEL[state]}</span>
            {(() => {
              // Steam's listing price, like the sell box, is what you receive; buyers pay Steam's fee on top.
              const ask = state === 'listed' ? current.listing?.price_cents : state === 'awaiting' ? current.pending?.price_cents : null
              return ask != null ? (
                <span className="mono price">
                  you get {formatEuro(ask)} · buyers see {formatEuro(steamBuyerPriceFromSeller(ask))}
                </span>
              ) : null
            })()}
          </div>

          {state === 'awaiting' && current.pending && (
            <p className="hint" aria-live="off">
              Steam is holding this sell until you approve it in the Steam Mobile app. Nothing is live on the market yet, and
              this card updates by itself once you do.{' '}
              <Clock>
                {(now) => {
                  const p = current.pending!
                  const at = (iso: string) => new Date(iso).getTime()
                  return (
                    <>
                      <span className="mono">Waiting {formatClock(now - at(p.created_at))}.</span>
                      {p.checks_at && p.gives_up_at && (
                        <>
                          {' '}
                          {now < at(p.checks_at)
                            ? `The app asks Steam whether it went through in ${formatClock(at(p.checks_at) - now)}`
                            : 'The app is checking with Steam'}
                          , and stops waiting in {formatClock(at(p.gives_up_at) - now)}.
                        </>
                      )}
                    </>
                  )
                }}
              </Clock>
            </p>
          )}
          {state === 'restricted' && (
            <p className="hint">
              Steam doesn't let you sell this on the Market yet
              {current.unlocks_at
                ? `: it unlocks ${formatUnlock(current.unlocks_at)} (${new Date(current.unlocks_at).toLocaleString()}).`
                : '.'}
            </p>
          )}
          {state === 'rejected' && (
            <div className="hint hint-warn retry">
              <p>
                That sell wasn't approved in Steam Mobile: it was declined there, or the confirmation expired (Steam doesn't say
                which). Nothing was listed and the item is available again.
              </p>
              {current.pending?.price_cents != null && (
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => void doSell(current, current.pending?.price_cents ?? undefined)}
                  disabled={sellingIds.includes(current.assetid)}
                >
                  Retry at {formatEuro(current.pending.price_cents)}
                </button>
              )}
            </div>
          )}

          {((sellable && grid?.csfloat) || onCsfloat) && (
            <div className="venue-switch" role="group" aria-label="Sell on">
              {(['steam', 'csfloat'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  className={`btn btn-sm ${shownVenue === v ? 'btn-primary' : 'btn-ghost'}`}
                  aria-pressed={shownVenue === v}
                  disabled={v === 'steam' ? onCsfloat : !grid?.csfloat}
                  onClick={() => setVenue(v)}
                >
                  {v === 'steam' ? 'Steam' : 'CSFloat'}
                </button>
              ))}
            </div>
          )}
          {shownVenue === 'csfloat' && (
            <CsfloatBox key={current.assetid} item={current} info={grid?.csfloat ?? null} log={pushLog} refresh={() => refreshGrid()} />
          )}

          {steamBox && priceable && (
            <StrategyNote
              item={current}
              listed={listed}
              onFill={(cents) => setSellPrices((prev) => ({ ...prev, [current.assetid]: centsToEuros(cents) }))}
            />
          )}
          {steamBox && priceable && chips.length > 0 && (
            <div className="quick-prices">
              <span className="quick-prices-label">Quick ask · you get / buyers see</span>
              {chips.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  className="btn btn-ghost btn-sm"
                  title={chip.title}
                  onClick={() =>
                    setSellPrices((prev) => ({
                      ...prev,
                      [current.assetid]: centsToEuros(chip.cents),
                    }))
                  }
                >
                  {chip.label}
                  <span className="quick-price-value">{formatEuro(chip.cents)}</span>
                  <span className="quick-price-buyer" aria-label={`buyers see ${formatEuro(chip.buyerCents)}`}>
                    / {formatEuro(chip.buyerCents)}
                  </span>
                </button>
              ))}
            </div>
          )}

          {steamBox && (
          <div className="sell-row">
            <input
              placeholder={listed ? 'New ask in €' : sellable ? 'Your ask in €' : '—'}
              value={sellPrices[current.assetid] ?? ''}
              onChange={(e) => setSellPrices((prev) => ({ ...prev, [current.assetid]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submit()
              }}
              disabled={!priceable || sellingIds.includes(current.assetid)}
              inputMode="decimal"
              autoComplete="off"
              aria-label="Your ask price in euros"
            />
            {priceable && (
              <button
                className="btn btn-primary"
                onClick={submit}
                disabled={sellingIds.includes(current.assetid)}
                title={listed ? 'Cancel the current listing and list it again at this price' : undefined}
              >
                {sellingIds.includes(current.assetid) ? 'Sending…' : listed ? 'Relist' : state === 'rejected' ? 'Try again' : 'Sell'}
              </button>
            )}
            {canCancel(current) && current.listing && (
              <button className="btn btn-ghost" onClick={() => void doCancel(current.listing?.listingid ?? '')}>
                Cancel listing
              </button>
            )}
          </div>
          )}
          {(() => {
            // The box stays open after the dump, when the copies are no longer sellable, to show the outcome.
            if (dumpIds) {
              const copies = (grid?.items ?? []).filter((i) => dumpIds.includes(i.assetid))
              return <DumpDialog key={dumpIds.join(',')} ids={dumpIds} items={copies} onClose={() => setDumpIds(null)} onDone={(r, name) => void dumpDone(r, name)} />
            }
            if (!steamBox || !sellable || current.prices.steam?.highest_buy_cents == null) return null
            const all = (grid?.items ?? []).filter((i) => i.market_hash_name === current.market_hash_name && canSell(i) && i.assetid !== current.assetid)
            const copies = [current, ...all].slice(0, DUMP_MAX)
            const total = all.length + 1
            const title = `Sell into the highest Steam buy order (${formatEuro(current.prices.steam.highest_buy_cents)})`
            // The Dump strategy makes these the main buttons.
            const cls = current.strategy === 'dump' ? 'btn btn-primary' : 'btn btn-ghost'
            return (
              <div className="sell-row">
                <button className={cls} title={title} onClick={() => setDumpIds([current.assetid])}>
                  Dump
                </button>
                {copies.length > 1 && (
                  <button className={cls} title={title} onClick={() => setDumpIds(copies.map((i) => i.assetid))}>
                    {copies.length < total ? `Dump ${copies.length} of ${total} copies` : `Dump all ${total} copies`}
                  </button>
                )}
              </div>
            )
          })()}
          {steamBox && priceable && typedAsk == null && !/^\s*€?\s*(\d+[.,]|0?|[.,])\s*$/.test(sellPrices[current.assetid] ?? '') && (
            <p className="hint hint-err">Type an amount like 12,50 or 1234,50 (1,234 could mean two things).</p>
          )}
          {steamBox && priceable && (
            <p className="footnote">
              You type the amount you receive; Steam adds its fee on top
              {typedAsk != null ? `, so buyers will see ${formatEuro(steamBuyerPriceFromSeller(typedAsk))}.` : '.'} The quick
              asks above already account for it.
              {listed && ' Relist cancels the current listing first, then lists it at the new price for you to approve in Steam Mobile.'}
            </p>
          )}
        </div>
      </div>
    )
  }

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

  return (
    <div className="app">
      <header className="appbar">
        <h1>SkinHQ</h1>
        <div className="appbar-right">
          {status?.loggedIn && (
            <span className="acct" title={status.steamid ?? undefined}>
              {status.accountName ?? status.steamid}
            </span>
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

      {status && !status.loggedIn && (
        <section className="card signin">
          <h2>Sign in to Steam</h2>
          {status.session?.state === 'dead' && <p className="hint hint-err">Steam session expired — sign in again.</p>}
          {loginError && <p className="hint hint-err">{loginError}</p>}
          <input
            placeholder="Steam account name"
            value={accountName}
            onChange={(e) => {
              setAccountName(e.target.value)
              setLoginError(null)
            }}
          />
          <input
            placeholder="Password"
            type="password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value)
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
              <input
                placeholder="Steam Guard code"
                value={twoFactorCode}
                onChange={(e) => {
                  setTwoFactorCode(e.target.value)
                  setLoginError(null)
                }}
              />
              <button className="btn btn-primary" onClick={() => void submitCode()} disabled={!twoFactorCode.trim()}>
                Sign in with code
              </button>
            </>
          ) : pendingApproval ? (
            <>
              <p className="hint">Approve the sign-in prompt in your Steam Mobile app.</p>
              <button className="btn btn-primary" disabled>
                Waiting for approval…
              </button>
              <button className="btn btn-ghost" onClick={() => void doLogout()}>
                Cancel
              </button>
            </>
          ) : (
            <button className="btn btn-primary" onClick={() => void doLogin()} disabled={!accountName || !password}>
              Sign in
            </button>
          )}
        </section>
      )}

{status?.loggedIn && (
        <section className="statusbar">
          <button className="btn btn-primary" onClick={() => void syncNow()} disabled={gridLoading}>
            {gridLoading ? 'Syncing…' : 'Sync now'}
          </button>
          {syncDisplay?.running && (
            <span className="chip prog">
              {syncDisplay.phase}
              {(syncDisplay.phase === 'prices' || syncDisplay.phase === 'sales') && syncDisplay.total > 0 ? ` ${syncDisplay.current}/${syncDisplay.total}` : '…'}
            </span>
          )}
          {!syncDisplay?.running && syncDisplay?.last.prices && (
            <span className="muted">
              {/* A sync skips prices that are still fresh, so the oldest price can predate the last sync. */}
              synced {relTime(syncDisplay.last.prices)}
              {oldestPrice && ` · oldest price ${relTime(oldestPrice)}`}
            </span>
          )}
          {!!syncDisplay?.autoSyncMin && syncDisplay.autoSyncMin > 0 && (
            <span className="chip">{formatAutoSyncMin(syncDisplay.autoSyncMin)}</span>
          )}
          {status?.session?.state === 'throttled' && (
            <span className="chip chip-warn">Steam rate-limiting this session — sync may be delayed.</span>
          )}
        </section>
      )}

      {status?.loggedIn && (syncDisplay?.errors ?? []).some((e) => !dismissedErrors.includes(e)) && (
        <div className="toasts">
          {(syncDisplay?.errors ?? [])
            .filter((e) => !dismissedErrors.includes(e))
            .map((e, idx) => (
              <div className="toast" key={idx}>
                <span>{e}</span>
                <button
                  className="btn btn-icon"
                  aria-label="Dismiss"
                  onClick={() => setDismissedErrors((prev) => [...prev, e])}
                >
                  ×
                </button>
              </div>
            ))}
        </div>
      )}

      {status?.loggedIn && detail && (
        <>
          <div className="scrim" onClick={closeDetail} />
          <div className="modal" onClick={closeDetail}>
            {renderDetailModal(detail)}
          </div>
        </>
      )}

      {status?.loggedIn && (
        <section className="workspace">
        {grid?.csfloat && <CsfloatTodoBanner todo={grid.csfloat.todo} />}
        <div className="grid-head">
          <div>
            <h2>Inventory</h2>
            <p className="muted counts" aria-live="polite">
              {`${grid?.counts.inventory ?? 0} owned · ${grid?.counts.marketable ?? 0} marketable · ${grid?.counts.listed ?? 0} listed`}
              {!!grid?.counts.csfloat_listed && ` · ${grid.counts.csfloat_listed} on CSFloat`}
              {!!grid?.counts.pending && ` · ${grid.counts.pending} awaiting approval`}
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
        {(!grid || grid.items.length === 0) && (
          <p className="muted">Nothing sellable yet. Sign in and hit “Sync now” to pull your inventory and market prices.</p>
        )}
        {grid && grid.items.length > 0 && view.shown === 0 && (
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
              <div className="cards">{group.items.map(renderCard)}</div>
            </div>
          ))
        ) : grid && grid.items.length > 0 ? (
          <div className="cards">{(view?.items ?? grid.items).map(renderCard)}</div>
        ) : null}
      </section>
      )}

      <footer>
        <button className="btn btn-ghost btn-sm" onClick={() => setDockOpen((v) => !v)}>
          {dockOpen ? 'Hide activity' : 'Show activity'}
        </button>
      </footer>

      {log.length > 0 && (
        <aside className={`dock${dockOpen ? '' : ' dock-closed'}`}>
          <div className="dock-head">
            <span>Activity</span>
            <span className="group-count">{log.length}</span>
            <button
              className="btn btn-icon"
              aria-label={dockOpen ? 'Collapse activity' : 'Expand activity'}
              onClick={() => setDockOpen((v) => !v)}
            >
              {dockOpen ? '▾' : '▴'}
            </button>
          </div>
          <ul>
            {[...log].reverse().map((line, i) => (
              <li key={i} className={line.kind}>
                {line.text}
              </li>
            ))}
          </ul>
        </aside>
      )}

      {settingsOpen && (
        <div className="settings-overlay" role="dialog" aria-modal="true" aria-label="Settings" onClick={() => setSettingsOpen(false)}>
          <div className="settings-card" onClick={(e) => e.stopPropagation()}>
            <button className="btn btn-icon card-close" aria-label="Close settings" onClick={() => setSettingsOpen(false)}>
              ×
            </button>

            <div className="settings-brand">
              <span className="settings-logo" aria-hidden="true" />
              <h2>SkinHQ</h2>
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
              <div className="theme-picker" role="radiogroup" aria-label="UI style">
                {THEMES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={theme === t.id}
                    className={`theme-chip${theme === t.id ? ' active' : ''}`}
                    onClick={() => setTheme(t.id)}
                  >
                    <span className="theme-swatch" style={{ background: t.bg }}>
                      <span className="theme-swatch-dot" style={{ background: t.accent }} />
                    </span>
                    <span className="theme-label">{t.label}</span>
                  </button>
                ))}
              </div>
            </section>

            {status?.loggedIn && <PurchaseImport onImported={() => void loadGrid()} />}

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
                        ? ` · ${new Date(__BUILD_TIME__).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`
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
                  <a href={`https://github.com/${__REPO__}/issues`} target="_blank" rel="noopener noreferrer">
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
        </div>
      )}
    </div>
  )
}