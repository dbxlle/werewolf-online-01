// server/server.js
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const ROLES = JSON.parse(fs.readFileSync(path.join(__dirname,'roles.json')));

const PORT = process.env.PORT || 3000;

// Simple in-memory rooms store
const rooms = new Map(); // id -> room

function makeId(prefix='r'){ return prefix + Math.random().toString(36).slice(2,9); }

function roomSummary(room){
  return {
    id: room.id,
    name: room.name,
    players: room.players.map(p=>({id:p.id,name:p.name,avatar:p.avatar,alive:p.alive})),
    limit: room.limit,
    phase: room.phase,
    ownerId: room.ownerId
  };
}

function getRoomsList(){
  return Array.from(rooms.values()).map(r=>({id:r.id,name:r.name,players:r.players.length,limit:r.limit,phase:r.phase}));
}

function assignRoles(room){
  const players = room.players;
  const pool = Array.from(room.roleSetup || []);
  // auto-fill with Villager
  while(pool.length < players.length) pool.push('Villager');
  // shuffle
  for(let i=pool.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [pool[i],pool[j]]=[pool[j],pool[i]]; }
  players.forEach((p,idx)=>{
    const rname = pool[idx] || 'Villager';
    p.role = ROLES[rname] ? ROLES[rname].name : 'Villager';
    p.roleKey = rname;
    p.alive = true;
    p.usesLeft = ROLES[rname] ? (ROLES[rname].uses||0) : 0;
  });
}

function countAlive(room){ return room.players.filter(p=>p.alive).length; }

io.on('connection', socket=>{
  socket.on('listRooms', (_,cb)=> cb && cb(getRoomsList()));

  socket.on('createRoom', (opts, cb)=>{
    if(!opts || !opts.name) return cb && cb({ok:false,error:'name_required'});
    const id = makeId();
    const room = {
      id, name: opts.name, password: opts.password || null, limit: opts.limit || 8,
      ownerId: opts.ownerId, players: [], roleSetup: opts.roleSetup || ['Werewolf','Seer','Villager','Villager'],
      phase: 'lobby', timers: {}
    };
    rooms.set(id, room);
    cb && cb({ok:true, room: roomSummary(room)});
    io.emit('roomsList', getRoomsList());
  });

  socket.on('joinRoom', ({roomId, player}, cb)=>{
    const room = rooms.get(roomId);
    if(!room) return cb && cb({ok:false,error:'no_room'});
    if(room.password && room.password !== (player.password||null)) return cb && cb({ok:false,error:'wrong_password'});
    if(room.players.length >= room.limit) return cb && cb({ok:false,error:'full'});
    const p = { id: player.id, name: player.name||'ผู้เล่น', avatar: player.avatar||null, socketId: socket.id, alive:true, role:null, roleKey:null, usesLeft:0 };
    room.players.push(p);
    socket.join(roomId);
    io.to(roomId).emit('roomUpdate', roomSummary(room));
    io.emit('roomsList', getRoomsList());
    cb && cb({ok:true, room: roomSummary(room)});
  });

  socket.on('startGame', ({roomId, ownerId}, cb)=>{
    const room = rooms.get(roomId);
    if(!room) return cb && cb({ok:false,error:'no_room'});
    if(room.ownerId !== ownerId) return cb && cb({ok:false,error:'not_owner'});
    assignRoles(room);
    room.phase = 'night';
    io.to(roomId).emit('gameStarted', roomSummary(room));
    io.to(roomId).emit('phaseChange', {phase:'night', duration: 120});
    // simple night timer
    room.timers.nightTimeout = setTimeout(()=> endNight(roomId), 120*1000);
    cb && cb({ok:true});
  });

  socket.on('sendChat', ({roomId, playerId, text, channel}, cb)=>{
    const room = rooms.get(roomId);
    if(!room) return cb && cb({ok:false});
    const p = room.players.find(x=>x.id===playerId) || {id:playerId,name:'ผู้เล่น'};
    const msg = {from:playerId, name:p.name, text, ts: Date.now(), channel};
    io.to(roomId).emit('chatMessage', msg);
    cb && cb({ok:true});
  });

  socket.on('useAbility', ({roomId, playerId, targetId, ability}, cb)=>{
    const room = rooms.get(roomId);
    if(!room) return cb && cb({ok:false});
    const p = room.players.find(x=>x.id===playerId);
    if(!p) return cb && cb({ok:false});
    room.timers.actions = room.timers.actions || [];
    room.timers.actions.push({from:playerId,to:targetId,ability});
    io.to(roomId).emit('actionUsed', {playerId, ability});
    // if all night actors used (simple check: all alive with abilities used at least once)
    const nightActors = room.players.filter(pl=> pl.roleKey && (ROLES[pl.roleKey] && (ROLES[pl.roleKey].abilities||[]).length>0) && pl.alive);
    const acted = new Set((room.timers.actions||[]).map(a=>a.from));
    if(nightActors.every(a=>acted.has(a.id))){
      if(room.timers.nightTimeout) clearTimeout(room.timers.nightTimeout);
      endNight(roomId);
    }
    cb && cb({ok:true});
  });

  socket.on('vote', ({roomId, voterId, targetId}, cb)=>{
    const room = rooms.get(roomId);
    if(!room) return cb && cb({ok:false});
    room.timers.votes = room.timers.votes || [];
    room.timers.votes.push({voterId, targetId});
    io.to(roomId).emit('voteUpdate', room.timers.votes.length);
    if(room.timers.votes.length >= countAlive(room)){
      if(room.timers.voteTimeout) clearTimeout(room.timers.voteTimeout);
      endVoting(roomId);
    }
    cb && cb({ok:true});
  });

  socket.on('reconnectPlayer', ({roomId, playerId}, cb)=>{
    const room = rooms.get(roomId);
    if(!room) return cb && cb({ok:false});
    const p = room.players.find(x=>x.id===playerId);
    if(!p) return cb && cb({ok:false});
    p.socketId = socket.id;
    socket.join(roomId);
    io.to(roomId).emit('playerReconnected', playerId);
    cb && cb({ok:true, room: roomSummary(room)});
  });

  socket.on('disconnect', ()=>{
    for(const room of rooms.values()){
      for(const p of room.players){
        if(p.socketId === socket.id){ p.socketId = null; p.disconnectedAt = Date.now(); io.to(room.id).emit('playerDisconnected', p.id); }
      }
    }
  });
});

function endNight(roomId){
  const room = rooms.get(roomId);
  if(!room) return;
  // resolve kill actions (simple: first kill wins)
  const kills = (room.timers.actions||[]).filter(a=>a.ability==='kill').map(a=>a.to);
  if(kills.length>0){
    const victimId = kills[0];
    const victim = room.players.find(p=>p.id===victimId);
    if(victim) victim.alive = false;
    io.to(roomId).emit('nightResult', {killed: victimId});
  } else {
    io.to(roomId).emit('nightResult', {killed: null});
  }
  room.phase = 'day';
  io.to(roomId).emit('phaseChange', {phase:'day', duration: 120});
  // start day timer to voting
  room.timers.dayTimeout = setTimeout(()=> startVoting(roomId), 120*1000);
}

function startVoting(roomId){
  const room = rooms.get(roomId);
  if(!room) return;
  room.phase = 'voting';
  room.timers.votes = [];
  io.to(roomId).emit('phaseChange', {phase:'voting', duration: 30});
  room.timers.voteTimeout = setTimeout(()=> endVoting(roomId), 30*1000);
}

function endVoting(roomId){
  const room = rooms.get(roomId);
  if(!room) return;
  const tally = {};
  (room.timers.votes||[]).forEach(v=> tally[v.targetId] = (tally[v.targetId]||0) + 1);
  let max = 0, victim=null, tie=false;
  for(const k in tally){
    if(tally[k] > max){ max = tally[k]; victim = k; tie = false; }
    else if(tally[k] === max) tie = true;
  }
  if(!tie && victim){
    const p = room.players.find(x=>x.id===victim);
    if(p) p.alive = false;
    io.to(roomId).emit('playerDied', victim);
  } else {
    io.to(roomId).emit('noOneDied');
  }
  // simple: continue next night
  startNight(roomId=null);
  // start next night properly (call startNightCycle)
  startNightCycle(roomId);
}

function startNightCycle(roomId){
  const room = rooms.get(roomId);
  if(!room) return;
  room.phase = 'night';
  room.timers.actions = [];
  io.to(roomId).emit('phaseChange', {phase:'night', duration: 120});
  room.timers.nightTimeout = setTimeout(()=> endNight(roomId), 120*1000);
}

// helper to avoid crash in endVoting startNight call
function startNight(roomId){
  // placeholder
}

server.listen(PORT, ()=> console.log('Server running on', PORT));
