var express = require('express');
var http = require('http');
var path = require('path');
var crypto = require('crypto');
var { Server } = require('socket.io');
var fs = require('fs');

var app = express();
var server = http.createServer(app);
var io = new Server(server);

var PORT = process.env.PORT || 3000;

// Host secret for authenticating host connections
var HOST_SECRET = process.env.HOST_SECRET || crypto.randomBytes(16).toString('hex');

// Load team data from JSON
var teamData = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'teams.json'), 'utf8'));

// Game state
var gameState = {
  players: {},        // socketId -> { teamIndex, teamName }
  hosts: {},          // socketId -> true (authenticated hosts)
  nextTeamIndex: 0,
  buzzQueue: [],      // ordered list of { socketId, teamName, teamIndex, timestamp }
  buzzLocked: false,
  scores: {}          // teamIndex -> score
};

// Initialize scores for all teams
teamData.teams.forEach(function(team, index) {
  gameState.scores[index] = 0;
});

// Serve static files from /files
app.use(express.static(path.join(__dirname, 'files')));
app.use(express.json());

// Routes
app.get('/', function(req, res) {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/buzzer', function(req, res) {
  res.sendFile(path.join(__dirname, 'files', 'buzzer.html'));
});

app.get('/host', function(req, res) {
  res.sendFile(path.join(__dirname, 'files', 'host.html'));
});

// API endpoint for team data
app.get('/api/teams', function(req, res) {
  res.json(teamData);
});

app.get('/api/state', function(req, res) {
  res.json({
    players: Object.keys(gameState.players).length,
    buzzLocked: gameState.buzzLocked,
    buzzQueue: gameState.buzzQueue,
    scores: gameState.scores
  });
});

// Helper: check if socket is an authenticated host or the board
function isHost(socket) {
  return gameState.hosts[socket.id] === true;
}

// Socket.IO connection handling
io.on('connection', function(socket) {
  var playerCount = Object.keys(gameState.players).length;
  console.log('Socket connected: ' + socket.id + ' (players: ' + playerCount + ')');

  // Host authentication
  socket.on('identify-host', function(secret) {
    if (secret === HOST_SECRET) {
      gameState.hosts[socket.id] = true;
      socket.emit('host-authenticated');
      console.log('Host authenticated: ' + socket.id);
    }
  });

  // Board connections also get host privileges (they manage scores)
  socket.on('identify-board', function() {
    gameState.hosts[socket.id] = true;
  });

  // Assign team to new buzzer connections
  socket.on('request-team', function() {
    // Guard against double-assignment
    if (gameState.players[socket.id]) {
      socket.emit('team-assigned', {
        teamIndex: gameState.players[socket.id].teamIndex,
        team: teamData.teams[gameState.players[socket.id].teamIndex]
      });
      return;
    }

    var teamIndex = gameState.nextTeamIndex;
    var team = teamData.teams[teamIndex];

    gameState.players[socket.id] = {
      teamIndex: teamIndex,
      teamName: team.name
    };

    socket.emit('team-assigned', {
      teamIndex: teamIndex,
      team: team
    });

    // Advance to next team (wrap around)
    gameState.nextTeamIndex = (gameState.nextTeamIndex + 1) % teamData.teams.length;

    io.emit('player-joined', {
      socketId: socket.id,
      teamIndex: teamIndex,
      teamName: team.name,
      totalPlayers: Object.keys(gameState.players).length
    });
  });

  // Handle buzz
  socket.on('buzz', function() {
    var player = gameState.players[socket.id];
    if (!player) return;

    if (gameState.buzzLocked) {
      socket.emit('buzz-rejected', { reason: 'Buzzers are locked' });
      return;
    }

    var alreadyBuzzed = gameState.buzzQueue.some(function(b) {
      return b.socketId === socket.id;
    });
    if (alreadyBuzzed) {
      socket.emit('buzz-rejected', { reason: 'Already buzzed' });
      return;
    }

    var buzzEntry = {
      socketId: socket.id,
      teamName: player.teamName,
      teamIndex: player.teamIndex,
      timestamp: Date.now()
    };

    gameState.buzzQueue.push(buzzEntry);

    var position = gameState.buzzQueue.length;

    socket.emit('buzz-confirmed', { position: position });

    io.emit('buzz-event', {
      teamName: player.teamName,
      teamIndex: player.teamIndex,
      position: position,
      queue: gameState.buzzQueue
    });
  });

  // Host controls (require authentication)
  socket.on('reset-buzzers', function() {
    if (!isHost(socket)) return;
    gameState.buzzQueue = [];
    gameState.buzzLocked = false;
    io.emit('buzzers-reset');
    console.log('Buzzers reset by host');
  });

  socket.on('lock-buzzers', function() {
    if (!isHost(socket)) return;
    gameState.buzzLocked = true;
    io.emit('buzzers-locked');
  });

  socket.on('unlock-buzzers', function() {
    if (!isHost(socket)) return;
    gameState.buzzLocked = false;
    io.emit('buzzers-unlocked');
  });

  // Score management (host or board only)
  socket.on('update-score', function(data) {
    if (!isHost(socket)) return;
    if (data && typeof data.teamIndex === 'number' && typeof data.points === 'number') {
      if (gameState.scores[data.teamIndex] === undefined) {
        gameState.scores[data.teamIndex] = 0;
      }
      gameState.scores[data.teamIndex] += data.points;
      io.emit('score-updated', {
        teamIndex: data.teamIndex,
        score: gameState.scores[data.teamIndex],
        allScores: gameState.scores
      });
    }
  });

  // Reset entire game (host only)
  socket.on('reset-game', function() {
    if (!isHost(socket)) return;
    gameState.buzzQueue = [];
    gameState.buzzLocked = false;
    teamData.teams.forEach(function(team, index) {
      gameState.scores[index] = 0;
    });
    io.emit('game-reset', { scores: gameState.scores });
    console.log('Game reset by host');
  });

  // Handle disconnection
  socket.on('disconnect', function() {
    var player = gameState.players[socket.id];

    if (player) {
      console.log('Player disconnected: ' + player.teamName + ' (' + socket.id + ')');
      delete gameState.players[socket.id];

      // Remove from buzz queue
      gameState.buzzQueue = gameState.buzzQueue.filter(function(b) {
        return b.socketId !== socket.id;
      });

      io.emit('player-left', {
        socketId: socket.id,
        teamName: player.teamName,
        totalPlayers: Object.keys(gameState.players).length
      });
    }

    // Clean up host registration
    delete gameState.hosts[socket.id];

    console.log('Socket disconnected: ' + socket.id + ' (players: ' + Object.keys(gameState.players).length + ')');
  });
});

server.listen(PORT, function() {
  console.log('Buzzer Jeopardy running on http://localhost:' + PORT);
  console.log('  Board:  http://localhost:' + PORT);
  console.log('  Buzzer: http://localhost:' + PORT + '/buzzer');
  console.log('  Host:   http://localhost:' + PORT + '/host');
  console.log('  Host Secret: ' + HOST_SECRET);
});
