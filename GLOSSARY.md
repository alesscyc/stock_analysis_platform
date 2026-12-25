# Stock Analysis Platform

Terms used for stock research and for routing live or simulated trades.

## Price patterns

**Price Pattern**:
A recognised chart shape in daily candles that suggests where price will go next. Every Price Pattern is either bullish or bearish and has a **Pattern status**.
_Avoid_: Chart pattern, formation

**Reversal pattern**:
A **Price Pattern** signalling that the current trend is ending: Double Top, Double Bottom, Head & Shoulders and Inverse Head & Shoulders.

**Continuation pattern**:
A **Price Pattern** signalling that the current trend is pausing and will resume in the same direction, such as a **Flag**.

**Pattern status**:
Where a **Price Pattern** stands: _pending_ (formed, awaiting a **Breakout**), _confirmed_ (a **Breakout** happened) or _failed_ (it reached **Invalidation** first).

**Neckline**:
The support or resistance line of a **Reversal pattern** that price must close through for a **Breakout**.

**Breakout**:
The first candle that closes beyond a **Price Pattern**'s trigger line in the expected direction, with enough volume when volume is required, confirming the pattern.

**Invalidation**:
The candle at which a **Price Pattern** is judged not to have played out, either by a close against it or by running out of time.

**Flagpole**:
The sharp, near-straight move that opens a **Flag**.
_Avoid_: Pole move, impulse

**Flag**:
A **Continuation pattern** made of a **Flagpole** followed by a short, narrow, near-parallel channel that drifts against or sideways to the pole. A _Bull Flag_ follows an upward pole; a _Bear Flag_ follows a downward one. A narrowing (triangular) pause is a pennant, not a Flag.
_Avoid_: Pennant

## Chart loading

**Chart load**:
The point when candlesticks for the selected stock are visible and usable; it never waits for **AI prediction** or **Backfill**.

**First paint data**:
The recent two-year slice of daily candles rendered first during a **Two-phase chart load**.

**Full history**:
The complete set of historical candles available for a stock back to its listing date.

**Two-phase chart load**:
Rendering **First paint data** first for an uncached stock, then fetching all remaining older candles of **Full history** in one background pass.
_Avoid_: Daily progressive load, backfill batching

**Backfill**:
Loading the remaining older portion of **Full history** after **Chart load** and prepending it off-screen to the left.

**Partial history**:
**First paint data** kept visible and usable when **Backfill** fails.

**Incremental sync**:
Updating a cached stock by fetching only recent candles since the last update (with a short overlap) rather than re-downloading **Full history**.

**Corporate-action invalidation**:
Discarding and re-fetching a stock's cached **Full history** when a stock split, dividend, or overlap-bar adjusted price drift indicates historical prices have changed.

**Local resampling**:
Deriving weekly and monthly candles directly from daily candles instead of fetching each timeframe separately.

**Viewport preservation**:
Keeping the currently visible date range unchanged when **Backfill** or **Incremental sync** updates the chart's candles.

**AI prediction**:
The model-generated trade recommendation and confidence for a stock, loaded independently after **Chart load**.

**Performance contract**:
The latency and request-count targets for **Chart load**, interval switching, and **Backfill** that the platform commits to meeting and verifying.

## AI chat

**AI chat connection**:
The service URL and API key used to connect the app's AI chat to an AI provider.

## Trading

**Live Account**:
Account reached through a connected IB Gateway or TWS. The broker account determines whether its orders are real or simulated.
_Avoid_: IB account

**Paper Account**:
The app's browser-local, USD-denominated simulated cash, holdings, and order history. It is separate from every Live Account and from IB's own paper-trading accounts; its orders never reach Interactive Brokers.
_Avoid_: Offline account, IB paper account

**Active Account**:
Live Account or Paper Account currently shown and used for user-confirmed order routing and AI context.
_Avoid_: Selected account

**Trading mode**:
The active destination for orders: Live mode or Paper mode.

**Live mode**:
Trading mode that makes a Live Account active and routes orders to it. It is the initial mode when IB Gateway or TWS is connected.
_Avoid_: IB mode

**Paper mode**:
Trading mode that makes the Paper Account active and routes orders to it. It activates automatically when IB Gateway or TWS is disconnected, while an explicit mode preference remains unchanged.
_Avoid_: Offline mode

**Paper Order**:
Simulated order belonging only to the Paper Account. It is never submitted, migrated, or synchronized to a Live Account.
_Avoid_: Offline order
