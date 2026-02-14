# Socket Server Technical Documentation

This document provides a detailed overview of the Socket Server architecture, its components, and communication protocols.

## Architecture Overview

The system is built on a "Hybrid In-Memory + Redis" architecture. Real-time events are handled by **Socket.io**, while **Redis** acts as a high-speed buffer for messages to prevent database bottlenecks and ensure persistence across server restarts.

### Core Stack
- **Node.js & Express**: Web server framework.
- **Socket.io**: Real-time bidirectional event-based communication.
- **Redis**: In-memory data structures for buffering and status tracking.
- **Axios**: HTTP client for communicating with the main backend API.

---

## 1. Core Components

### Redis Client
The server connects to a global Redis instance. It uses the following key strategies:
- `chat:buffer:<room_id>`: (List) Buffers messages for a specific room.
- `message:<message_id>:status`: (String) Stores the current status of a message (e.g., "delivered", "seen").

### Room Participant Tracking
Managed via a `Map` (`roomParticipants`) that maps `room_id` to a `Set` of `user_ids`. This tracks who is currently joined in which room, enabling automatic determination of message recipients and notification logic.

### Active Screen Tracking
Managed via `userActiveRooms` Map. Tracks which room a user is currently viewing on their screen. This is used to decide whether to send a socket event or a push notification.

---

## 2. Helper Functions

### DB Interactions
- `saveMessageToDB(data)`: Saves a single message to the main database via the `/user/chat/save` API.
- `updateMessageStatusInDB(messageId, status)`: Updates message status (e.g., 'seen') in the DB via `/user/chat/change-message-status`.
- `flushRoomMessages(room)`: Bulk saves all buffered messages in Redis for a specific room to the DB and clears the buffer.

### Notifications & History
- `sendPushNotification(data)`: Sends mobile push notifications for users who are disconnected or not viewing the active chat.
- `getChatHistory(room)`: Merges historical data from the DB with recent buffered messages in Redis to provide a seamless chat history experience.

---

## 3. Real-time Events (Socket.io)

### Connection & Setup
- `connection`: Authenticates user, joins they to a private `user:<user_id>` room, and persists their socket token.
- `joinRoom`: User joins a chat session. Triggers sending of `pendingMessages`.
- `leaveRoom`: User exits a session. Triggers a buffer flush.

### Messaging Flow
1. **`chatMessage`**:
   - Received from sender.
   - Server registers timestamp (server-time).
   - Message is pushed to Redis buffer.
   - Status 'delivered' is set in Redis.
   - Message emitted to recipient (if connected) or Push Notification sent (if not).
   - Confirmation sent back to sender.

2. **`messageSeen`**:
   - Updates status to 'seen' in both Redis and DB.
   - Notifies the original sender.

3. **`chatMessageTyping`**:
   - Transparently relays typing status to the other room participant.

### Screen State
- `enterChatScreen`: Notifies that user is looking at a specific chat.
- `leaveChatScreen`: User moved away from the chat screen.

---

## 4. Timer System

### Timer API Endpoints (HTTP)
- `POST /update-server-timer`: Starts/Updates a local countdown timer for a room based on an `endTime`.
- `POST /kill-server-timer`: Forcefully stops a timer and flushes messages.

### Background Logic
A global `setInterval` runs every second to:
- Update all active room timers.
- Emit `timerUpdate` to participants.
- When a timer expires:
  - Deletes the timer.
  - Emits `timerEnded`.
  - Calls `flushRoomMessages`.
  - Notifies the main API via `/user/chat/end`.

---

## 5. Deployment

The project includes an `ecosystem.config.js` (referenced in `package.json`) and a cron job for daily restarts to ensure long-term stability.

```bash
npm run pRun  # Runs PM2 with production and daily restart config
```
