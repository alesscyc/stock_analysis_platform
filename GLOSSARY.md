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
