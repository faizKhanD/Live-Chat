# Socket Server

A robust Node.js socket server utilizing Express, Socket.io, and Redis for real-time communication and chat features.

## Prerequisites

- [Node.js](https://nodejs.org/) (v14+)
- [Redis Server](https://redis.io/)
- npm or yarn

## Installation

1. Clone the repository:
   ```bash
   git clone <repository-url>
   cd socket
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Configure Environment Variables:
   Create a `.env` file from the `.env.example`:
   ```bash
   cp .env.example .env
   ```
   Fill in your Redis credentials:
   - `REDIS_HOST`: Your Redis server hostname
   - `REDIS_PORT`: Your Redis server port
   - `REDIS_PASSWORD`: Your Redis server password

## Running the Server

### Development Mode (with Nodemon)
```bash
npm start
```

### Production Mode (with PM2)
The server can be managed via PM2 using the `pRun` script which includes daily restarts:
```bash
npm run pRun
```

## Features

- **Real-time Messaging**: Reliable delivery using Socket.io.
- **Redis Buffering**: Messages are buffered in Redis for high performance before being flushed to the database.
- **Room Management**: Support for private rooms and participant tracking.
- **Timer System**: Server-side countdown timers for chat sessions with natural expiration handling.
- **Push Notifications**: Integration with external APIs to notify disconnected users.
- **Message Status Tracking**: Real-time updates for "delivered" and "seen" statuses.

## Documentation

For a deep dive into the technical architecture and API endpoints, please refer to the [DOCUMENTATION.md](DOCUMENTATION.md) file.
