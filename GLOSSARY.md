# Stock Analysis Platform

Terms used for stock research and for routing live or simulated trades.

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
