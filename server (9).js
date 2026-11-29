const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    transports: ['websocket', 'polling'],
    cors: { origin: "*" }
});

app.use(express.static(path.join(__dirname)));

const rooms = {};
const SUITS = ['♠', '♥', '♦', '♣'];
const VALUES = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const VALUE_RANK = {
    '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
    '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13, 'A': 14
};

function createDeck() {
    const deck = [];
    for (const s of SUITS) {
        for (const v of VALUES) {
            deck.push({ suit: s, value: v, rank: VALUE_RANK[v] });
        }
    }
    return deck.sort(() => Math.random() - 0.5);
}

function getRoomState(roomId) {
    const room = rooms[roomId];
    if (!room) return null;
    return {
        roomId: room.id,
        mode: room.mode,
        players: room.players.map(p => ({
            id: p.id,
            name: p.name,
            avatar: p.avatar,
            isBot: p.isBot,
            seat: p.seat,
            team: p.seat % 2 === 0 ? 'A' : 'B',
            cardCount: p.hand.length
        })),
        status: room.status,
        trump: room.mode === 'hidden' && !room.trumpRevealed ? 'HIDDEN' : room.trump,
        trumpRevealed: room.trumpRevealed,
        turn: room.turn,
        tableCards: room.tableCards,
        tablePiles: room.tablePiles,
        scores: room.scores,
        sars: room.sars,
        roundSarsWon: room.roundSarsWon,
        crownSeat: room.crownSeat,
        completedSars: room.completedSars,
        trumpCaller: room.trumpCaller
    };
}

function startNewRound(roomId) {
    const room = rooms[roomId];
    if (!room) return;

    room.deck = createDeck();
    room.status = 'shuffling';
    room.trump = null;
    room.trumpRevealed = room.mode !== 'hidden';
    room.tableCards = [];
    room.tablePiles = [];
    room.consecutiveWins = { team: null, count: 0 };
    room.sars = { A: 0, B: 0 };
    room.roundSarsWon = { A: 0, B: 0 };
    room.turn = room.dealer % 4;
    room.trumpCaller = room.turn;

    io.to(roomId).emit('shufflingCards', { state: getRoomState(roomId) });

    setTimeout(() => {
        if (!rooms[roomId]) return;
        room.status = 'dealing';
        room.players.forEach((p, idx) => {
            p.hand = room.deck.slice(idx * 5, (idx + 1) * 5);
        });

        io.to(roomId).emit('roundStarted', { state: getRoomState(roomId) });
        room.players.forEach(p => {
            if (!p.isBot) io.to(p.id).emit('yourHand', p.hand);
        });

        setTimeout(() => {
            if (!rooms[roomId]) return;
            room.status = 'selecting_trump';
            io.to(roomId).emit('updateState', getRoomState(roomId));
            checkBotAction(roomId);
        }, 2100);
    }, 1600);
}

function dealRemainingCards(roomId) {
    const room = rooms[roomId];
    if (!room) return;

    room.players.forEach((p, idx) => {
        const extra = room.deck.slice(20 + idx * 8, 20 + (idx + 1) * 8);
        p.hand = p.hand.concat(extra);
    });

    room.status = 'playing';
    io.to(roomId).emit('secondDeal', { state: getRoomState(roomId) });

    room.players.forEach(p => {
        if (!p.isBot) io.to(p.id).emit('yourHand', p.hand);
    });

    setTimeout(() => checkBotAction(roomId), 1800);
}

function checkBotAction(roomId) {
    const room = rooms[roomId];
    if (!room) return;
    const currentPlayer = room.players[room.turn];
    if (!currentPlayer || !currentPlayer.isBot) return;

    setTimeout(() => {
        if (!rooms[roomId]) return;
        if (room.status === 'selecting_trump') {
            room.trump = SUITS[Math.floor(Math.random() * SUITS.length)];
            dealRemainingCards(roomId);
        } else if (room.status === 'playing') {
            const leadSuit = room.tableCards.length > 0 ? room.tableCards[0].card.suit : null;
            let validCards = currentPlayer.hand;
            if (leadSuit) {
                const sameSuit = currentPlayer.hand.filter(c => c.suit === leadSuit);
                if (sameSuit.length > 0) {
                    validCards = sameSuit;
                } else if (room.mode === 'hidden' && !room.trumpRevealed) {
                    room.trumpRevealed = true;
                    const caller = room.players[room.trumpCaller] || {};
                    io.to(roomId).emit('rangRevealed', {
                        requesterName: currentPlayer.name,
                        callerName: caller.name || 'Player',
                        trump: room.trump,
                        state: getRoomState(roomId)
                    });
                }
            }
            const chosenCard = validCards[Math.floor(Math.random() * validCards.length)];
            if (chosenCard) handlePlayCard(roomId, currentPlayer.id, chosenCard);
        }
    }, 1150);
}

function evaluateTrick(room) {
    let winningPlay = room.tableCards[0];
    for (const play of room.tableCards) {
        const c = play.card;
        const w = winningPlay.card;
        if (room.trumpRevealed && c.suit === room.trump && w.suit !== room.trump) {
            winningPlay = play;
        } else if (c.suit === w.suit && c.rank > w.rank) {
            winningPlay = play;
        }
    }
    return winningPlay;
}

function handlePlayCard(roomId, playerId, card) {
    const room = rooms[roomId];
    if (!room || room.status !== 'playing') return;

    const pIndex = room.players.findIndex(p => p.id === playerId);
    if (pIndex !== room.turn) return;

    const player = room.players[pIndex];
    const cardIdx = player.hand.findIndex(c => c.suit === card.suit && c.value === card.value);
    if (cardIdx === -1) return;

    if (room.tableCards.length > 0) {
        const leadSuit = room.tableCards[0].card.suit;
        const hasLeadSuit = player.hand.some(c => c.suit === leadSuit);
        if (hasLeadSuit && card.suit !== leadSuit) return;
    }

    player.hand.splice(cardIdx, 1);
    room.tableCards.push({ seat: player.seat, name: player.name, card });

    if (!player.isBot) io.to(player.id).emit('yourHand', player.hand);

    if (room.tableCards.length < 4) {
        room.turn = (room.turn + 1) % 4;
        io.to(roomId).emit('cardPlayed', { state: getRoomState(roomId) });
        checkBotAction(roomId);
    } else {
        io.to(roomId).emit('cardPlayed', { state: getRoomState(roomId), trickComplete: true });
        setTimeout(() => {
            if (!rooms[roomId]) return;
            const winner = evaluateTrick(room);
            const winnerPlayer = room.players[winner.seat];
            const winningTeam = winner.seat % 2 === 0 ? 'A' : 'B';

            room.tablePiles.push({
                cards: [...room.tableCards],
                winnerSeat: winner.seat,
                team: winningTeam
            });

            room.tableCards = [];
            room.turn = winner.seat;

            const targetSars = room.mode === 'five_sar' ? 5 : (room.mode === 'double_sar' ? 2 : 1);

            if (room.consecutiveWins.team === winningTeam) {
                room.consecutiveWins.count++;
                if (room.consecutiveWins.count >= 2) {
                    room.sars[winningTeam]++;
                    room.consecutiveWins = { team: null, count: 0 };

                    if (room.sars[winningTeam] >= targetSars) {
                        const collectedHands = room.tablePiles.length;
                        room.scores[winningTeam] += collectedHands;
                        room.roundSarsWon[winningTeam] += 1;
                        room.crownSeat = winner.seat;

                        room.completedSars.unshift({
                            team: winningTeam,
                            playerName: winnerPlayer.name,
                            avatar: winnerPlayer.avatar,
                            handsCount: collectedHands,
                            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                        });

                        io.to(roomId).emit('sarCollected', {
                            winnerSeat: winner.seat,
                            winnerName: winnerPlayer.name,
                            team: winningTeam,
                            handsCount: collectedHands,
                            state: getRoomState(roomId)
                        });

                        room.tablePiles = [];
                        room.sars = { A: 0, B: 0 };
                    }
                }
            } else {
                room.consecutiveWins = { team: winningTeam, count: 1 };
            }

            if (room.players[0].hand.length === 0) {
                if (room.tablePiles.length > 0) {
                    room.scores[winningTeam] += room.tablePiles.length;
                    room.tablePiles = [];
                }

                const sarsA = room.roundSarsWon.A;
                const sarsB = room.roundSarsWon.B;
                const totalSars = sarsA + sarsB;

                const winTeam = sarsA !== sarsB
                    ? (sarsA > sarsB ? 'A' : 'B')
                    : (room.scores.A >= room.scores.B ? 'A' : 'B');
                const loseTeam = winTeam === 'A' ? 'B' : 'A';

                // Coat sirf tab jab kisi ek team ne tamam sars jeeti hon aur doosri team ko 0 sar mili ho
                const isCoat = totalSars > 0 && room.roundSarsWon[loseTeam] === 0;
                const callerTeam = room.trumpCaller % 2 === 0 ? 'A' : 'B';
                const isRangCoat = isCoat && callerTeam === loseTeam;

                room.dealer = (room.dealer + 1) % 4;
                io.to(roomId).emit('roundOver', {
                    winnerTeam: winTeam,
                    sarsWon: { ...room.roundSarsWon },
                    scores: { ...room.scores },
                    isCoat,
                    isRangCoat
                });
                room.scores = { A: 0, B: 0 };
                room.roundSarsWon = { A: 0, B: 0 };
                setTimeout(() => {
                    if (rooms[roomId] && rooms[roomId].players.some(p => !p.isBot)) {
                        startNewRound(roomId);
                    }
                }, 4200);
            } else {
                io.to(roomId).emit('trickWon', { winnerSeat: winner.seat, state: getRoomState(roomId) });
                checkBotAction(roomId);
            }
        }, 2000);
    }
}

function removePlayerFromRoom(socket) {
    for (const rId in rooms) {
        const room = rooms[rId];
        const idx = room.players.findIndex(p => p.id === socket.id);
        if (idx !== -1) {
            socket.leave(rId);
            if (room.status === 'waiting') {
                room.players.splice(idx, 1);
                room.players.forEach((p, i) => { p.seat = i; });
            } else {
                room.players[idx].isBot = true;
                room.players[idx].name += ' (Bot)';
                checkBotAction(rId);
            }
            if (room.players.filter(p => !p.isBot).length === 0) {
                delete rooms[rId];
            } else {
                io.to(rId).emit('updateState', getRoomState(rId));
            }
        }
    }
}

io.on('connection', (socket) => {
    socket.on('joinRoom', ({ roomId, name, avatar, mode }) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        socket.join(roomId);

        if (!rooms[roomId] || rooms[roomId].players.every(p => p.isBot)) {
            rooms[roomId] = {
                id: roomId,
                mode: mode || 'double_sar',
                players: [],
                status: 'waiting',
                deck: [],
                trump: null,
                trumpRevealed: true,
                turn: 0,
                dealer: 0,
                tableCards: [],
                tablePiles: [],
                scores: { A: 0, B: 0 },
                sars: { A: 0, B: 0 },
                roundSarsWon: { A: 0, B: 0 },
                consecutiveWins: { team: null, count: 0 },
                crownSeat: null,
                completedSars: []
            };
        }

        const room = rooms[roomId];
        if (room.players.length === 0 && mode) room.mode = mode;

        const existingIdx = room.players.findIndex(p => p.id === socket.id);
        if (existingIdx === -1 && room.players.length < 4) {
            const seat = room.players.length;
            room.players.push({
                id: socket.id,
                name: name || `Player ${seat + 1}`,
                avatar: avatar || '👑',
                isBot: false,
                seat,
                hand: []
            });
        }
        io.to(roomId).emit('updateState', getRoomState(roomId));
        if (room.players.length === 4 && room.status === 'waiting') {
            startNewRound(roomId);
        }
    });

    socket.on('leaveRoom', () => {
        removePlayerFromRoom(socket);
    });

    socket.on('setMode', ({ roomId, mode }) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        const room = rooms[roomId];
        if (room && room.status === 'waiting') {
            room.mode = mode;
            io.to(roomId).emit('updateState', getRoomState(roomId));
        }
    });

    socket.on('makePair', ({ roomId, friendId }) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        const room = rooms[roomId];
        if (!room || room.status !== 'waiting') return;
        const meIdx = room.players.findIndex(p => p.id === socket.id);
        const frIdx = room.players.findIndex(p => p.id === friendId);
        if (meIdx !== -1 && frIdx !== -1 && meIdx !== frIdx) {
            const me = room.players[meIdx];
            const friend = room.players[frIdx];
            const others = room.players.filter((_, idx) => idx !== meIdx && idx !== frIdx);
            const ordered = [];
            ordered[0] = me;
            ordered[2] = friend;
            if (others[0]) ordered[1] = others[0];
            if (others[1]) ordered[3] = others[1];
            room.players = ordered.filter(Boolean);
            room.players.forEach((p, idx) => { p.seat = idx; });
            io.to(roomId).emit('updateState', getRoomState(roomId));
        }
    });

    socket.on('startWithBots', ({ roomId, name, avatar, mode }) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        socket.join(roomId);

        if (!rooms[roomId] || rooms[roomId].players.every(p => p.isBot)) {
            rooms[roomId] = {
                id: roomId,
                mode: mode || 'double_sar',
                players: [],
                status: 'waiting',
                deck: [],
                trump: null,
                trumpRevealed: true,
                turn: 0,
                dealer: 0,
                tableCards: [],
                tablePiles: [],
                scores: { A: 0, B: 0 },
                sars: { A: 0, B: 0 },
                roundSarsWon: { A: 0, B: 0 },
                consecutiveWins: { team: null, count: 0 },
                crownSeat: null,
                completedSars: []
            };
        }

        const room = rooms[roomId];
        if (mode && room.status === 'waiting') room.mode = mode;

        if (!room.players.some(p => p.id === socket.id)) {
            room.players.push({
                id: socket.id,
                name: name || 'Player 1',
                avatar: avatar || '👑',
                isBot: false,
                seat: room.players.length,
                hand: []
            });
        }

        const humans = room.players.filter(p => !p.isBot);
        const botNames = ['🦁 Sher Khan', '🦅 Shaheen', '🎩 Nawab', '🔥 Sultan'];
        const botAvatars = ['🦁', '🦅', '🎩', '🔥'];
        const seats = [null, null, null, null];

        if (humans.length === 2) {
            seats[0] = humans[0];
            seats[2] = humans[1];
        } else {
            humans.forEach((h, i) => { if (i < 4) seats[i] = h; });
        }

        for (let i = 0; i < 4; i++) {
            if (!seats[i]) {
                seats[i] = {
                    id: `BOT_${i}_${Date.now()}`,
                    name: botNames[i],
                    avatar: botAvatars[i],
                    isBot: true,
                    seat: i,
                    hand: []
                };
            } else {
                seats[i].seat = i;
            }
        }
        room.players = seats;
        startNewRound(roomId);
    });

    socket.on('selectTrump', ({ roomId, suit }) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        const room = rooms[roomId];
        if (!room || room.status !== 'selecting_trump') return;
        const p = room.players[room.turn];
        if (p && p.id === socket.id) {
            room.trump = suit;
            dealRemainingCards(roomId);
        }
    });

    socket.on('revealTrump', (roomId) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        const room = rooms[roomId];
        if (!room || room.mode !== 'hidden') return;
        const requester = room.players.find(p => p.id === socket.id);
        const caller = room.players[room.trumpCaller] || {};
        room.trumpRevealed = true;
        io.to(roomId).emit('rangRevealed', {
            requesterName: requester ? requester.name : 'Player',
            callerName: caller.name || 'Player',
            trump: room.trump,
            state: getRoomState(roomId)
        });
        io.to(roomId).emit('updateState', getRoomState(roomId));
    });

    socket.on('playCard', ({ roomId, card }) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        handlePlayCard(roomId, socket.id, card);
    });

    socket.on('chatMessage', ({ roomId, name, text }) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        io.to(roomId).emit('chatMessage', { senderId: socket.id, name, text });
    });

    socket.on('voiceData', ({ roomId, audio }) => {
        roomId = (roomId || 'RANG1').trim().toUpperCase();
        socket.to(roomId).emit('voiceData', { senderId: socket.id, audio });
    });

    socket.on('disconnect', () => {
        removePlayerFromRoom(socket);
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Rang Club Server running on port ${PORT}`));
