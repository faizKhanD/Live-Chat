const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const axios = require("axios");
const cors = require("cors");
const { createClient } = require("redis");
require("dotenv").config();

const PORT = 65282;
const API_URL = 'https://app.astroera.in/api';

// --- Redis Setup (Global) ---
console.log('Initializing Redis Client...');
const redisOptions = {
    socket: {
        host: process.env.REDIS_HOST,
        port: Number(process.env.REDIS_PORT)
    },
    password: process.env.REDIS_PASSWORD
}
const redisClient = createClient(redisOptions);
redisClient.on('error', err => console.log('Redis Client Error', err));
(async () => {
    try {
        await redisClient.connect();
        console.log('✅ Redis Connected');
    } catch (e) {
        console.error('❌ Redis Connection Failed:', e.message);
    }
})();

// Local Timer storage
const roomTimers = {};
// Room Participant Tracking: room_id -> Set of user_ids
const roomParticipants = new Map();
// Chat Screen Tracking: user_id -> room_id (the room they are actively viewing)
const userActiveRooms = new Map();
// Track rooms currently being flushed to prevent duplicate saves
const flushingRooms = new Set();
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"],
        allowedHeaders: ["Content-Type"],
        credentials: true
    }
});

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// --- HELPER FUNCTIONS ---

// Helper: Save message to DB
async function saveMessageToDB(data) {
    try {
        await axios.post(`${API_URL}/user/chat/save`, {
            messageId: data.messageId,
            room_id: data.room_id || data.request_session_id,
            user_id: data.user_id,
            message: data.message,
            status: 'sent', // Initial status
            image: data.image,
            time: data.time
        });
        console.log(`💾 Message saved to DB: ${data.messageId}`);
    } catch (error) {
        console.error("❌ DB Save Failed:", error.response ? error.response.data : error.message);
    }
}

// Helper: Update message status in DB
async function updateMessageStatusInDB(messageId, status) {
    try {
        await axios.post(`${API_URL}/user/chat/change-message-status`, {
            message_id: messageId,
            status: status
        });
        console.log(`🔄 DB Status Updated: ${messageId} -> ${status}`);
    } catch (error) {
        console.error("❌ DB Status Update Failed:", error.response ? error.response.data : error.message);
    }
}

// Helper: Send Push Notification to disconnected user
async function sendPushNotification(data) {
    try {
        const FormData = require('form-data');
        const formData = new FormData();
        
        formData.append('messageId', data.messageId);
        formData.append('room_id', data.room_id);
        formData.append('sender_id', data.sender_id);
        formData.append('message', data.message);
        
        await axios.post(`${API_URL}/user/chat/sendMessage-notification`, formData, {
            headers: formData.getHeaders()
        });
        
        console.log(`🔔 Push notification sent for message: ${data.messageId}`);
    } catch (error) {
        console.error("❌ Push Notification Failed:", error.response ? error.response.data : error.message);
    }
}

// Helper: Get Chat History
// Helper: Get Chat History
async function getChatHistory(room) {
    let history = [];
    try {
        // 1. Fetch from DB
        const response = await axios.get(`${API_URL}/user/chat/chat-history/${room}`);
        if (response.data && (response.data.success || response.data.status)) {
             // Handle paginated response (data.data) or direct array
             history = response.data.data?.data || response.data.data || [];
        } else if (Array.isArray(response.data)) {
             history = response.data;
        }
    } catch (error) {
        console.error("❌ Fetch Chat History Failed:", error.message);
    }

    try {
        // 2. Fetch from Redis Buffer
        const key = `chat:buffer:${room}`;
        const bufferedStrings = await redisClient.lRange(key, 0, -1);
        
        if (bufferedStrings && bufferedStrings.length > 0) {
            const bufferedMsgs = bufferedStrings.map(s => JSON.parse(s));
            console.log(`➕ Merging ${bufferedMsgs.length} buffered messages for ${room}`);

            // SYNC STATUS: Fetch latest status from Redis Key (updates stale buffer status)
            try {
                const statusKeys = bufferedMsgs.map(m => `message:${m.messageId}:status`);
                if (statusKeys.length > 0) {
                    const statuses = await redisClient.mGet(statusKeys);
                    bufferedMsgs.forEach((msg, index) => {
                        if (statuses[index]) {
                            msg.status = statuses[index];
                        }
                    });
                }
            } catch (err) { console.error("Redis Status Sync Error:", err.message); }

            const uniqueMap = new Map();
            
            history.forEach(m => uniqueMap.set(m.messageId, m));

            bufferedMsgs.forEach(m => {
                // Map 'image' to 'fileurl' if missing, to match DB schema roughly
                if (m.image && !m.fileurl) m.fileurl = m.image;
                uniqueMap.set(m.messageId, m);
            });

            history = Array.from(uniqueMap.values());
            
            // Optional: Sort by time
            history.sort((a, b) => new Date(a.time) - new Date(b.time));
        }
    } catch (redisError) {
         console.error("Redis History Fetch Error:", redisError.message);
    }

    return { data: history };
}


// Helper: Timer Logic
function startRoomTimer(room, duration, endTime, io) {
    roomTimers[room] = {
        duration,
        endTime,
        remainingTime: duration,
        isActive: true
    };
    console.log(`⏱️ Timer START for room ${room}: ${duration}s, Ends: ${endTime}`);
    io.to(room).emit("timerUpdate", duration);
}
// Helper: Flush Room Messages
async function flushRoomMessages(room) {
    // Prevent concurrent flushes of the same room
    if (flushingRooms.has(room)) {
        console.log(`⏭️ Skipping flush for room ${room} - already in progress`);
        return;
    }
    
    flushingRooms.add(room);
    const key = `chat:buffer:${room}`;
    
    try {
        const messages = await redisClient.lRange(key, 0, -1);
        if (!messages || messages.length === 0) {
            flushingRooms.delete(room);
            return;
        }

        const parsedMessages = messages.map(msg => JSON.parse(msg));
        console.log(`🚀 Flushing ${parsedMessages.length} messages for room ${room}...`);

        // SYNC STATUS: Fetch latest status from Redis before bulk save
        try {
            const statusKeys = parsedMessages.map(m => `message:${m.messageId}:status`);
            if (statusKeys.length > 0) {
                const statuses = await redisClient.mGet(statusKeys);
                parsedMessages.forEach((msg, index) => {
                    if (statuses[index]) {
                        msg.status = statuses[index];
                        console.log(`🔄 Synced status for ${msg.messageId}: ${statuses[index]}`);
                    }
                });
            }
        } catch (err) { 
            console.error("Redis Status Sync Error during flush:", err.message); 
        }

        const response = await axios.post(`${API_URL}/user/chat/save-bulk`, {
            messages: parsedMessages
        });

        if (response.data && (response.data.success || response.data.status)) {
            console.log(`✅ Bulk save success for room ${room}`);
            await redisClient.del(key);
            
            // Clean up status keys after successful save
            try {
                const statusKeys = parsedMessages.map(m => `message:${m.messageId}:status`);
                if (statusKeys.length > 0) {
                    await redisClient.del(statusKeys);
                    console.log(`🧹 Cleaned up ${statusKeys.length} status keys`);
                }
            } catch (err) {
                console.error("Redis Status Cleanup Error:", err.message);
            }
        } else {
            console.error(`❌ Bulk save failed for room ${room}:`, response.data);
        }
    } catch (error) {
        console.error(`❌ Flush Error for room ${room}:`, error.message);
    } finally {
        // Always remove from flushing set when done
        flushingRooms.delete(room);
    }
}


// --- EXPRESS API ENDPOINTS ---
app.get("/", (req, res) => {
    res.send("Socket Server is Running! (In-Memory Mode + Redis)");
});

app.post("/update-server-timer", (req, res) => {
    console.log('API: update-server-timer');
    const { room, endTime } = req.body;
    if (!room || !endTime) return res.status(400).json({ error: "Missing data" });

    const targetTime = new Date(endTime).getTime();
    const duration = Math.max(0, Math.floor((targetTime - Date.now()) / 1000));

    startRoomTimer(room, duration, endTime, io);
    res.json({ success: true, message: "Timer updated (Local)", duration });
});

app.post("/kill-server-timer", async (req, res) => {
    const { room } = req.body;
    console.log(`API: kill-server-timer for room ${room}`);
    if (roomTimers[room]) {
        delete roomTimers[room];
        console.log(`✅ Local timer killed for room ${room}`);
    } else {
        console.log(`⚠️ No active timer found to kill for room ${room}`);
    }
    io.to(room).emit("timerEnded");
    await flushRoomMessages(room); // Ensure messages are saved when timer is killed
    res.json({ success: true, message: "Timer kill processed (Local)" });
});

// --- TIMER BACKGROUND INTERVAL ---
// Global Ticker: Runs once per second for ALL rooms
setInterval(() => {
    const now = Date.now();
    for (const room in roomTimers) {
        const { endTime, isActive } = roomTimers[room];
        if (!isActive) continue;

        const targetTime = new Date(endTime).getTime();
        const remainingTime = Math.max(0, Math.floor((targetTime - now) / 1000));
        roomTimers[room].remainingTime = remainingTime;

        if (remainingTime > 0) {
            io.to(room).emit("timerUpdate", remainingTime);
        } else {
            delete roomTimers[room];
            io.to(room).emit("timerEnded");
            console.log(`⌛ Timer ended for room ${room}. Flushing messages and calling API...`);
            flushRoomMessages(room); // Ensure messages are saved when timer ends naturally
            
            axios.post(`${API_URL}/user/chat/end`, {
                chat_id: room,
                end_time: endTime,
                host: "cohost",
                roomEntryType: "leave",
            }).catch((error) => console.error("Timer API Error:", error.message));
        }
    }
}, 1000);

// --- SOCKET.IO EVENTS ---
io.on("connection", async (socket) => {
    // Check both query and auth object for user_id (best practice)
    const user_id = socket.handshake.query.user_id || socket.handshake.auth.user_id;
    const socket_id = socket.id;

    console.log(`🟢 New Connection | User: ${user_id || 'Guest'} | Socket: ${socket_id}`);

    if (user_id) {
        // Join a private room for this user.
        socket.join(`user:${user_id}`);
        
        // Persist (legacy support)
        try {
            axios.post(`${API_URL}/save-socket-token`, {
                user_id,
                socket_token: socket_id,
            }).catch(err => console.error("Save Token API Failed:", err.message));
        } catch (error) {
            console.error("Save Token Logic Error:", error.message);
        }
    }

    socket.on("disconnecting", () => {
        console.log(`🔻 Disconnecting | User: ${user_id || 'Guest'} | Socket: ${socket_id}`);
        for (const room of socket.rooms) {
            // Skip socket's own room and user-specific rooms
            if (room !== socket.id && !room.startsWith('user:')) {
                console.log(`💾 Flushing messages for room ${room} due to user ${user_id} disconnecting`);
                flushRoomMessages(room);
            }
        }
    });

    socket.on("disconnect", () => {
         console.log(`🔴 Disconnected | User: ${user_id || 'Guest'} | Socket: ${socket_id}`);
         if (user_id) {
             userActiveRooms.delete(user_id);
         }
    });

    // --- Chat Logic using Rooms ---

    socket.on("chatMessage", async (data) => {
        console.log("Event: chatMessage", data);
        
        // Extract sender and room info
        const senderId = data.user_id; // user_id is the sender
        const room = data.room_id;
        const { messageId } = data;
        
        // Auto-determine target user from room participants
        let targetUserId = null;
        if (roomParticipants.has(room)) {
            const participants = Array.from(roomParticipants.get(room));
            // Target is the other user in the room (not the sender)
            targetUserId = participants.find(id => id != senderId);
        }
        
        if (!targetUserId) {
            console.warn(`⚠️ Could not determine target user for room ${room}`);
        }
        
        // Ensure consistent timestamp - use server time to match created_at
        // Format: YYYY-MM-DD HH:mm:ss (MySQL datetime format)
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        const hours = String(now.getHours()).padStart(2, '0');
        const minutes = String(now.getMinutes()).padStart(2, '0');
        const seconds = String(now.getSeconds()).padStart(2, '0');
        data.time = `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
        
        // Mark as delivered immediately
        data.status = "delivered";
        
        // 1. Buffer message to Redis
        try {
            await redisClient.rPush(`chat:buffer:${room}`, JSON.stringify(data));
            console.log(`📥 Buffered message: ${messageId} in room ${room}`);
        } catch (e) {
            console.error("Redis Buffer Error:", e);
        }

        // 2. Save status to Redis (Fast Access)
        try {
            await redisClient.set(`message:${messageId}:status`, 'delivered');
        } catch (e) { console.error("Redis Set Error:", e); }

        // 3. Emit message and handle notifications
        if (targetUserId) {
            // Check if user is actively viewing THIS room
            const activeRoomForTarget = userActiveRooms.get(targetUserId);
            const isTargetViewingRoom = activeRoomForTarget === room;

            // Send via socket anyway if they are connected (could be on different screen)
            socket.to(`user:${targetUserId}`).emit("message", data);
            
            if (isTargetViewingRoom) {
                console.log(`📤 Message sent to user:${targetUserId} (Active in room)`);
            } else {
                // Determine reason for notification
                const targetSockets = await io.in(`user:${targetUserId}`).fetchSockets();
                const isConnected = targetSockets.length > 0;
                
                if (isConnected) {
                    console.log(`📱 User ${targetUserId} is connected but not viewing room ${room} (Viewing: ${activeRoomForTarget || 'None'})`);
                } else {
                    console.log(`📴 User ${targetUserId} is disconnected from socket`);
                }

                // Send push notification
                await sendPushNotification({
                    messageId: messageId,
                    room_id: room,
                    sender_id: senderId, // Corrected: Pass the actual sender's ID
                    message: data.message
                });
            }
        }
        
        // 4. Emit delivered status to SENDER
        socket.emit("messageDelivered", { ...data, status: "delivered" });
    });

    socket.on("chatMessageTyping", (data) => {
        const room = data.room_id;
        const senderId = data.user_id;
        
        // Auto-determine target user from room participants
        let targetUserId = null;
        if (roomParticipants.has(room)) {
            const participants = Array.from(roomParticipants.get(room));
            targetUserId = participants.find(id => id != senderId);
        }
        
        if (targetUserId) {
            socket.to(`user:${targetUserId}`).emit("chatMessageTyping", data);
        } else {
            // console.log(`⚠️ Typing event: No target found for sender ${senderId} in room ${room}`);
        }
    });

    socket.on("messageSeen", async (data) => {
        const { messageId, room_id: room } = data;
        const senderId = user_id; // Person who saw the message
        
        console.log(`👀 Message Seen: ${messageId} by user ${senderId}`);

        // Auto-determine target user (original sender) from room participants
        let targetUserId = null;
        if (roomParticipants.has(room)) {
            const participants = Array.from(roomParticipants.get(room));
            targetUserId = participants.find(id => id != senderId);
        }

        // 1. Update Redis
        try {
            await redisClient.set(`message:${messageId}:status`, 'seen');
            console.log(`✅ Redis Status Updated: ${messageId} -> seen`);
        } catch (e) { console.error("Redis Error:", e); }
        
        // 2. Update DB
        console.log('maeking seen in db');
      const messsagedbresponse= await updateMessageStatusInDB(messageId, 'seen');
      console.log('messsagedbresponse',messsagedbresponse);

        // 3. Notify original Sender
        if (targetUserId) {
            socket.to(`user:${targetUserId}`).emit("messageSeen", { messageId, status: "seen", room_id: room });
            console.log(`📤 Seen notification sent to user:${targetUserId}`);
        }
    });

    // NOTE: messageDelivered handler removed - messages are auto-marked as delivered in chatMessage
    // Keeping this would cause duplicate DB saves
    /*
    socket.on("messageDelivered", async (data) => {
        const { messageId, room_id: room } = data;
        const senderId = user_id; // Person who received the message
        
        console.log(`📬 Message Delivered: ${messageId} to user ${senderId}`);

        // Auto-determine target user (original sender) from room participants
        let targetUserId = null;
        if (roomParticipants.has(room)) {
            const participants = Array.from(roomParticipants.get(room));
            targetUserId = participants.find(id => id != senderId);
        }

        // 1. Update Redis
        try {
            await redisClient.set(`message:${messageId}:status`, 'delivered');
            console.log(`✅ Redis Status Updated: ${messageId} -> delivered`);
        } catch (e) { console.error("Redis Error:", e); }

        // 2. Update DB
        updateMessageStatusInDB(messageId, 'delivered');
        
        // 3. Notify original Sender
        if (targetUserId) {
            socket.to(`user:${targetUserId}`).emit("messageDelivered", { messageId, status: "delivered", room_id: room });
            console.log(`📤 Delivered notification sent to user:${targetUserId}`);
        }
    });
    */

    socket.on("request_notification", (data) => {
         const { user_id: targetUserId } = data;
         socket.to(`user:${targetUserId}`).emit("request_notification", data);
    });

    // --- ROOM MANAGEMENT ---
    socket.on("joinRoom", async (room) => {
        await socket.join(room);
        console.log(`🚪 User ${user_id || socket.id} joined room ${room}`);
        
        // Track participant in room
        if (!roomParticipants.has(room)) {
            roomParticipants.set(room, new Set());
        }
        roomParticipants.get(room).add(user_id);
        console.log(`👥 Room ${room} participants:`, Array.from(roomParticipants.get(room)));
        
        // 1. Fetch Request Pending Messages / History
        const historyData = await getChatHistory(room);
        if (historyData) {
             const messages = historyData.data || historyData;
             if (Array.isArray(messages)) {
                socket.emit("pendingMessages", { messages: messages });
                console.log(`📜 Sent pending messages to ${room} (Count: ${messages.length})`);
             }
        }

        socket.emit("joinedRoom", { room, success: true });
        
        // Check if there is an active timer for this room and send it immediately
        if (roomTimers[room] && roomTimers[room].isActive) {
            console.log(`   -> Sending immediate timer update: ${roomTimers[room].remainingTime}s`);
            socket.emit("timerUpdate", roomTimers[room].remainingTime);
        } else {
            console.log(`   -> No active timer found currently for room ${room}`);
        }
    });

    socket.on("enterChatScreen", (data) => {
        const { room_id } = data;
        if (user_id && room_id) {
            userActiveRooms.set(user_id, room_id);
            console.log(`👁️ User ${user_id} is now viewing chat room ${room_id}`);
        }
    });

    socket.on("leaveChatScreen", (data) => {
        const { room_id } = data;
        if (user_id) {
            userActiveRooms.delete(user_id);
            console.log(`👁️‍🗨️ User ${user_id} left chat screen for room ${room_id}`);
        }
    });

    socket.on("leaveRoom", (room) => {
        socket.leave(room);
        
        // Remove participant from room tracking
        if (roomParticipants.has(room)) {
            roomParticipants.get(room).delete(user_id);
            // Clean up empty rooms
            if (roomParticipants.get(room).size === 0) {
                roomParticipants.delete(room);
            }
        }
        
        // Also remove from active screen tracking
        if (user_id) {
            userActiveRooms.delete(user_id);
        }
        
        console.log(`👋 User ${user_id} left room ${room}`);
        flushRoomMessages(room); // Ensure messages are saved when a user manually leaves
    });

    // --- Client-Initiated Timer (Legacy/Fallback) ---
    socket.on("startTimer", ({ room, endTime }) => {
        console.log(`Socket request to start timer: ${room}`);
        const targetTime = new Date(endTime).getTime();
        const duration = Math.max(0, Math.floor((targetTime - Date.now()) / 1000));
        startRoomTimer(room, duration, endTime, io);
    });
});

server.listen(PORT, () => {
    console.log(`🚀 Socket Server running on port ${PORT} (In-Memory + Global Redis)`);
});
