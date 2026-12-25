import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import WebSocket from 'ws';
import {
  createRelayServer,
  buildIceServersFromConfig,
  isPublicIpv4Literal,
  expandIceServersWithResolvedIps,
  sanitizeOptionalMac,
} from '../server.mjs';

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextMsg(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (!predicate || predicate(msg)) {
        cleanup();
        resolve(msg);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error('WebSocket closed unexpectedly'));
    };
    function cleanup() {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
    }
    ws.on('message', onMessage);
    ws.on('close', onClose);
  });
}

async function run() {
  const relay = createRelayServer({
    accessKey: 'secret-room-key',
    stunUrls: 'stun:stun.example.com:3478',
    turnUrls: 'turn:turn.example.com:3478?transport=udp',
    turnSecret: 'hmac-test-secret',
    turnTtlSec: 3600,
    enableDohTurnResolution: false,
  });

  await new Promise((resolve) => relay.server.listen(0, '127.0.0.1', resolve));
  const addr = relay.server.address();
  const baseHttp = `http://127.0.0.1:${addr.port}`;
  const baseWs = `ws://127.0.0.1:${addr.port}/ws/signaling`;

  try {
    // 0. Default China-friendly STUN pool (no google.com timeout fallback)
    const defaultIce = buildIceServersFromConfig({});
    assert.deepEqual(
      defaultIce.map((s) => s.urls),
      [
        'stun:stun.miwifi.com:3478',
        'stun:stun.chat.bilibili.com:3478',
        'stun:stun.hitv.com:3478',
      ]
    );

    // 1. /health and /api/ice with dynamic HMAC TURN credential (accessKey gated)
    const healthRes = await fetch(`${baseHttp}/health`).then((r) => r.json());
    assert.equal(healthRes.ok, true);
    assert.equal(healthRes.service, 'airdesk-relay-server');
    assert.equal(healthRes.protocolVersion, 2);
    assert.equal(healthRes.stunCount, 1);
    assert.equal(healthRes.hasTurn, true);
    assert.equal(healthRes.requiresAccessKey, true);

    const unauthIce = await fetch(`${baseHttp}/api/ice`);
    assert.equal(unauthIce.status, 401);

    const iceRes = await fetch(`${baseHttp}/api/ice`, {
      headers: { 'X-AirDesk-Access-Key': 'secret-room-key' },
    }).then((r) => r.json());
    assert.equal(iceRes.ok, true);
    assert.equal(iceRes.iceServers.length, 2);
    const turnEntry = iceRes.iceServers[1];
    assert.equal(turnEntry.urls, 'turn:turn.example.com:3478?transport=udp');
    const expectedCred = crypto
      .createHmac('sha1', 'hmac-test-secret')
      .update(turnEntry.username)
      .digest('base64');
    assert.equal(turnEntry.credential, expectedCred);

    // 2. RELAY_ACCESS_KEY rejects bad key
    const badHost = await openWs(baseWs);
    const badErrP = nextMsg(badHost, (m) => m.type === 'error');
    badHost.send(JSON.stringify({ type: 'host:create', accessKey: 'wrong-key' }));
    const badErr = await badErrP;
    assert.match(badErr.message, /密钥/);
    badHost.close();

    // 3. Valid host creates room, bad code fails, good code joins & gets approved
    const hostWs = await openWs(baseWs);
    const createdP = nextMsg(hostWs, (m) => m.type === 'host:created');
    hostWs.send(
      JSON.stringify({
        type: 'host:create',
        accessKey: 'secret-room-key',
        hostLabel: 'Test-PC',
        audioEnabled: true,
      })
    );
    const created = await createdP;
    assert.match(created.code, /^\d{6}$/);
    assert.equal(created.iceServers.length, 2);

    const clientWs = await openWs(baseWs);
    const wrongJoinP = nextMsg(clientWs, (m) => m.type === 'error');
    clientWs.send(JSON.stringify({ type: 'client:join', code: '000000' }));
    await wrongJoinP;

    const waitingP = nextMsg(clientWs, (m) => m.type === 'client:waiting_approval');
    const approvalReqP = nextMsg(hostWs, (m) => m.type === 'host:approval_request');
    clientWs.send(
      JSON.stringify({
        type: 'client:join',
        code: created.code,
        deviceLabel: 'Xiaomi 13',
        platformHint: 'Android App',
      })
    );
    await waitingP;
    const reqMsg = await approvalReqP;
    assert.equal(reqMsg.client.deviceLabel, 'Xiaomi 13');

    const approvedP = nextMsg(clientWs, (m) => m.type === 'client:approved');
    hostWs.send(JSON.stringify({ type: 'host:approval_decision', approved: true, mode: 'full_control' }));
    const approved = await approvedP;
    assert.equal(approved.protoVersion, 2);
    assert.equal(approved.mode, 'full_control');
    assert.equal(approved.audioEnabled, true);
    assert.equal(approved.iceServers.length, 2);
    assert.ok(approved.sessionToken && approved.sessionToken.length >= 16);

    // 4. Bidirectional SDP & ICE relay
    const hostOfferP = nextMsg(hostWs, (m) => m.type === 'rtc:offer');
    clientWs.send(JSON.stringify({ type: 'rtc:offer', sdp: 'v=0-offer' }));
    assert.equal((await hostOfferP).sdp, 'v=0-offer');

    const clientAnsP = nextMsg(clientWs, (m) => m.type === 'rtc:answer');
    hostWs.send(JSON.stringify({ type: 'rtc:answer', sdp: 'v=0-answer' }));
    assert.equal((await clientAnsP).sdp, 'v=0-answer');

    // 5. Session token auto-reconnect while old socket is still open (must NOT emit host:client_disconnected)
    let spuriousDisconnect = false;
    const onHostMsg = (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type === 'host:client_disconnected') spuriousDisconnect = true;
    };
    hostWs.on('message', onHostMsg);

    const reconnWs = await openWs(baseWs);
    const reconnApprovedP = nextMsg(reconnWs, (m) => m.type === 'client:approved');
    const hostReconnP = nextMsg(hostWs, (m) => m.type === 'host:client_reconnected');
    reconnWs.send(JSON.stringify({ type: 'client:join', sessionToken: approved.sessionToken }));
    const reconnApproved = await reconnApprovedP;
    assert.equal(reconnApproved.reconnected, true);
    assert.equal(reconnApproved.audioEnabled, true);
    assert.equal((await hostReconnP).mode, 'full_control');
    await new Promise((r) => setTimeout(r, 80));
    hostWs.off('message', onHostMsg);
    assert.equal(spuriousDisconnect, false);

    // 5b. Host downgrades active mode -> reconnect respects view_only
    hostWs.send(JSON.stringify({ type: 'host:update_config', activeMode: 'view_only' }));
    await new Promise((r) => setTimeout(r, 30));
    const reconnWs2 = await openWs(baseWs);
    const reconn2ApprovedP = nextMsg(reconnWs2, (m) => m.type === 'client:approved');
    const hostReconn2P = nextMsg(hostWs, (m) => m.type === 'host:client_reconnected');
    reconnWs2.send(JSON.stringify({ type: 'client:join', sessionToken: approved.sessionToken }));
    const reconn2Approved = await reconn2ApprovedP;
    assert.equal(reconn2Approved.mode, 'view_only');
    assert.equal((await hostReconn2P).mode, 'view_only');
    reconnWs2.close();
    await nextMsg(hostWs, (m) => m.type === 'host:client_disconnected');

    // 6. Emergency stop revokes session tokens
    const reconnWs3 = await openWs(baseWs);
    const reconn3ApprovedP = nextMsg(reconnWs3, (m) => m.type === 'client:approved');
    reconnWs3.send(JSON.stringify({ type: 'client:join', sessionToken: approved.sessionToken }));
    await reconn3ApprovedP;
    const permP = nextMsg(reconnWs3, (m) => m.type === 'session:permission_updated');
    hostWs.send(JSON.stringify({ type: 'host:emergency_stop' }));
    assert.equal((await permP).controlEnabled, false);
    reconnWs3.close();
    await nextMsg(hostWs, (m) => m.type === 'host:client_disconnected');

    const expiredWs = await openWs(baseWs);
    const expiredErrP = nextMsg(expiredWs, (m) => m.type === 'error');
    expiredWs.send(JSON.stringify({ type: 'client:join', sessionToken: approved.sessionToken }));
    await expiredErrP;

    expiredWs.close();
    hostWs.close();

    // 7. v2 persistent hostId + hostSecret reclaim & desktop-delegated token verification
    const hostId = '482910537';
    const hostSecret = crypto.randomBytes(24).toString('hex');
    const hostIssuedToken = crypto.randomBytes(16).toString('hex');

    const v2Host1 = await openWs(baseWs);
    const v2Created1P = nextMsg(v2Host1, (m) => m.type === 'host:created');
    v2Host1.send(
      JSON.stringify({
        type: 'host:create',
        protoVersion: 2,
        hostId,
        hostSecret,
        accessKey: 'secret-room-key',
        hostLabel: 'Home-PC',
        audioEnabled: false,
      })
    );
    const v2Created1 = await v2Created1P;
    assert.equal(v2Created1.hostId, hostId);
    assert.equal(v2Created1.protoVersion, 2);

    // 7a. Initial 6-digit pairing returns hostId + host-issued sessionToken
    const v2Client1 = await openWs(baseWs);
    const v2ReqP = nextMsg(v2Host1, (m) => m.type === 'host:approval_request');
    v2Client1.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        code: v2Created1.code,
        deviceLabel: 'Xiaomi 13',
        platformHint: 'Android App',
      })
    );
    await v2ReqP;
    const v2App1P = nextMsg(v2Client1, (m) => m.type === 'client:approved');
    v2Host1.send(
      JSON.stringify({
        type: 'host:approval_decision',
        approved: true,
        mode: 'full_control',
        sessionToken: hostIssuedToken,
      })
    );
    const v2App1 = await v2App1P;
    assert.equal(v2App1.hostId, hostId);
    assert.equal(v2App1.sessionToken, hostIssuedToken);

    // 7b. Explicit host session:close + disconnect -> client joining with hostId + sessionToken gets HOST_OFFLINE (retryable)
    const v2ClosedP = nextMsg(v2Client1, (m) => m.type === 'session:closed');
    v2Host1.send(JSON.stringify({ type: 'session:close', reason: 'host_stop' }));
    v2Host1.close();
    await v2ClosedP;
    await new Promise((r) => setTimeout(r, 40));

    const offlineClient = await openWs(baseWs);
    const offlineErrP = nextMsg(offlineClient, (m) => m.type === 'error');
    offlineClient.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        hostId,
        sessionToken: hostIssuedToken,
      })
    );
    const offlineErr = await offlineErrP;
    assert.equal(offlineErr.code, 'HOST_OFFLINE');
    assert.equal(offlineErr.retryable, true);
    offlineClient.close();

    // 7c. Wrong hostSecret attempting to hijack hostId is rejected
    const rogueHost = await openWs(baseWs);
    const rogueErrP = nextMsg(rogueHost, (m) => m.type === 'error');
    rogueHost.send(
      JSON.stringify({
        type: 'host:create',
        protoVersion: 2,
        hostId,
        hostSecret: 'wrong-host-secret-000000',
        accessKey: 'secret-room-key',
      })
    );
    const rogueErr = await rogueErrP;
    assert.match(rogueErr.message, /校验失败/);
    rogueHost.close();

    // 7d. Genuine host reconnects and reclaims same hostId; client reconnects via host:verify_token
    const v2Host2 = await openWs(baseWs);
    const v2Created2P = nextMsg(v2Host2, (m) => m.type === 'host:created');
    v2Host2.send(
      JSON.stringify({
        type: 'host:create',
        protoVersion: 2,
        hostId,
        hostSecret,
        accessKey: 'secret-room-key',
        hostLabel: 'Home-PC',
      })
    );
    const v2Created2 = await v2Created2P;
    assert.equal(v2Created2.hostId, hostId);
    assert.notEqual(v2Created2.code, v2Created1.code);

    // Keep v2Client1 open until host approves new socket -> must only kick v2Client1 AFTER approved === true
    const v2Client2 = await openWs(baseWs);
    const verifyReqP = nextMsg(v2Host2, (m) => m.type === 'host:verify_token');
    v2Client2.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        hostId,
        sessionToken: hostIssuedToken,
        deviceLabel: 'Xiaomi 13',
      })
    );
    const verifyReq = await verifyReqP;
    assert.equal(verifyReq.sessionToken, hostIssuedToken);
    assert.ok(verifyReq.verifyId);

    const v2App2P = nextMsg(v2Client2, (m) => m.type === 'client:approved');
    const v2HostReconnP = nextMsg(v2Host2, (m) => m.type === 'host:client_reconnected');
    v2Host2.send(
      JSON.stringify({
        type: 'host:token_verified',
        verifyId: verifyReq.verifyId,
        approved: true,
        mode: 'full_control',
      })
    );
    const v2App2 = await v2App2P;
    assert.equal(v2App2.reconnected, true);
    assert.equal(v2App2.hostId, hostId);
    assert.equal(v2App2.mode, 'full_control');
    assert.equal((await v2HostReconnP).mode, 'full_control');

    // 7e. Rejected host:token_verified keeps activeClientWs intact and records IP failure
    const badTokenClient = await openWs(baseWs);
    const verifyBadP = nextMsg(v2Host2, (m) => m.type === 'host:verify_token');
    badTokenClient.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        hostId,
        sessionToken: 'revoked-token-1234567890',
      })
    );
    const verifyBad = await verifyBadP;
    const badTokenErrP = nextMsg(badTokenClient, (m) => m.type === 'error');
    v2Host2.send(
      JSON.stringify({
        type: 'host:token_verified',
        verifyId: verifyBad.verifyId,
        approved: false,
        reason: '凭证已被电脑端撤销',
      })
    );
    const badTokenErr = await badTokenErrP;
    assert.equal(badTokenErr.code, 'TOKEN_INVALID');
    assert.equal(v2Client2.readyState, WebSocket.OPEN);

    // 7f. Concurrent verifyId cap (max 4)
    const verifyFloodClients = [];
    for (let i = 0; i < 4; i += 1) {
      const c = await openWs(baseWs);
      verifyFloodClients.push(c);
      const p = nextMsg(v2Host2, (m) => m.type === 'host:verify_token');
      c.send(
        JSON.stringify({
          type: 'client:join',
          protoVersion: 2,
          hostId,
          sessionToken: `flood-token-${i}-1234567890`,
        })
      );
      await p;
    }
    const fifthClient = await openWs(baseWs);
    const fifthErrP = nextMsg(fifthClient, (m) => m.type === 'error');
    fifthClient.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        hostId,
        sessionToken: 'flood-token-5-1234567890',
      })
    );
    const fifthErr = await fifthErrP;
    assert.equal(fifthErr.retryable, true);

    fifthClient.close();
    for (const c of verifyFloodClients) c.close();
    badTokenClient.close();
    v2Client1.close();

    // 7g. Host session:close frees active client slot immediately for new client join
    const v2SessionClosedP = nextMsg(v2Client2, (m) => m.type === 'session:closed');
    v2Host2.send(JSON.stringify({ type: 'session:close', reason: '电脑端已移除当前设备信任凭证' }));
    const v2SessionClosed = await v2SessionClosedP;
    assert.match(v2SessionClosed.reason, /移除/);

    const v2Client3 = await openWs(baseWs);
    const v2Wait3P = nextMsg(v2Client3, (m) => m.type === 'client:waiting_approval');
    const v2Req3P = nextMsg(v2Host2, (m) => m.type === 'host:approval_request');
    v2Client3.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        code: v2Created2.code,
        deviceLabel: 'New Phone',
        platformHint: 'Android App',
      })
    );
    await v2Wait3P;
    assert.equal((await v2Req3P).client.deviceLabel, 'New Phone');

    v2Client3.close();
    v2Client2.close();
    v2Host2.close();

    // 8. Unattended password challenge-response forwarding & protection
    const p2HostId = 'k7m2p9x4q1w8';
    const p2HostSecret = crypto.randomBytes(24).toString('hex');
    const p2HostWs = await openWs(baseWs);
    const p2CreatedP = nextMsg(p2HostWs, (m) => m.type === 'host:created');
    p2HostWs.send(
      JSON.stringify({
        type: 'host:create',
        protoVersion: 2,
        hostId: p2HostId,
        hostSecret: p2HostSecret,
        accessKey: 'secret-room-key',
        hostLabel: 'P2-PC',
      })
    );
    const p2Created = await p2CreatedP;
    assert.equal(p2Created.hostId, p2HostId);

    // 8a. Password disabled error
    const pwDisabledClient = await openWs(baseWs);
    const chalReq1P = nextMsg(p2HostWs, (m) => m.type === 'host:password_challenge_request');
    pwDisabledClient.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        authMode: 'password',
        hostId: p2HostId,
      })
    );
    const chalReq1 = await chalReq1P;
    const pwDisabledErrP = nextMsg(pwDisabledClient, (m) => m.type === 'error');
    p2HostWs.send(
      JSON.stringify({
        type: 'host:password_challenge_reply',
        challengeId: chalReq1.challengeId,
        ok: false,
        code: 'PASSWORD_DISABLED',
        message: '目标电脑未开启无人值守访问密码',
      })
    );
    const pwDisabledErr = await pwDisabledErrP;
    assert.equal(pwDisabledErr.code, 'PASSWORD_DISABLED');
    pwDisabledClient.close();

    // 8b. Existing active client stays connected during password challenge & failed attempts
    const activeClient = await openWs(baseWs);
    const activeReqP = nextMsg(p2HostWs, (m) => m.type === 'host:approval_request');
    activeClient.send(JSON.stringify({ type: 'client:join', code: p2Created.code }));
    await activeReqP;
    const activeAppP = nextMsg(activeClient, (m) => m.type === 'client:approved');
    p2HostWs.send(
      JSON.stringify({
        type: 'host:approval_decision',
        approved: true,
        mode: 'view_only',
        sessionToken: crypto.randomBytes(16).toString('hex'),
      })
    );
    await activeAppP;

    const badPwClient = await openWs(baseWs);
    const badChalReqP = nextMsg(p2HostWs, (m) => m.type === 'host:password_challenge_request');
    badPwClient.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        authMode: 'password',
        hostId: p2HostId,
      })
    );
    const badChalReq = await badChalReqP;
    const clientChal1P = nextMsg(badPwClient, (m) => m.type === 'client:password_challenge');
    p2HostWs.send(
      JSON.stringify({
        type: 'host:password_challenge_reply',
        challengeId: badChalReq.challengeId,
        ok: true,
        nonce: 'n1'.repeat(12),
        salt: 's1'.repeat(8),
        kdf: 'scrypt',
        n: 16384,
        r: 8,
        p: 1,
        dkLen: 32,
      })
    );
    const clientChal1 = await clientChal1P;
    assert.equal(clientChal1.hostId, p2HostId);

    const hostVerify1P = nextMsg(p2HostWs, (m) => m.type === 'host:password_verify');
    badPwClient.send(
      JSON.stringify({
        type: 'client:password_response',
        challengeId: clientChal1.challengeId,
        proof: '00'.repeat(32),
      })
    );
    const hostVerify1 = await hostVerify1P;
    const badPwErrP = nextMsg(badPwClient, (m) => m.type === 'error');
    p2HostWs.send(
      JSON.stringify({
        type: 'host:password_verified',
        challengeId: hostVerify1.challengeId,
        approved: false,
        code: 'PASSWORD_INVALID',
        message: '访问密码错误（还剩 4 次机会）',
      })
    );
    const badPwErr = await badPwErrP;
    assert.equal(badPwErr.code, 'PASSWORD_INVALID');
    // Crucial: activeClient must NOT be kicked during challenge or on rejection
    assert.equal(activeClient.readyState, WebSocket.OPEN);
    badPwClient.close();

    // 8c. Successful password challenge replaces activeClient ONLY after approved === true
    const goodPwClient = await openWs(baseWs);
    const goodChalReqP = nextMsg(p2HostWs, (m) => m.type === 'host:password_challenge_request');
    goodPwClient.send(
      JSON.stringify({
        type: 'client:join',
        protoVersion: 2,
        authMode: 'password',
        hostId: p2HostId,
        deviceLabel: 'New Phone P2',
      })
    );
    const goodChalReq = await goodChalReqP;
    const clientChal2P = nextMsg(goodPwClient, (m) => m.type === 'client:password_challenge');
    p2HostWs.send(
      JSON.stringify({
        type: 'host:password_challenge_reply',
        challengeId: goodChalReq.challengeId,
        ok: true,
        nonce: 'n2'.repeat(12),
        salt: 's1'.repeat(8),
        kdf: 'scrypt',
        n: 16384,
        r: 8,
        p: 1,
        dkLen: 32,
      })
    );
    await clientChal2P;

    const hostVerify2P = nextMsg(p2HostWs, (m) => m.type === 'host:password_verify');
    goodPwClient.send(
      JSON.stringify({
        type: 'client:password_response',
        challengeId: goodChalReq.challengeId,
        proof: 'ab'.repeat(32),
      })
    );
    const hostVerify2 = await hostVerify2P;
    const pwIssuedTok = crypto.randomBytes(16).toString('hex');
    const goodAppP = nextMsg(goodPwClient, (m) => m.type === 'client:approved');
    const hostReconnP2 = nextMsg(p2HostWs, (m) => m.type === 'host:client_reconnected');
    p2HostWs.send(
      JSON.stringify({
        type: 'host:password_verified',
        challengeId: hostVerify2.challengeId,
        approved: true,
        mode: 'full_control',
        sessionToken: pwIssuedTok,
      })
    );
    const goodApp = await goodAppP;
    assert.equal(goodApp.hostId, p2HostId);
    assert.equal(goodApp.sessionToken, pwIssuedTok);
    assert.equal(goodApp.mode, 'full_control');
    assert.equal((await hostReconnP2).deviceLabel, 'New Phone P2');

    goodPwClient.close();
    activeClient.close();
    p2HostWs.close();

    // 9. PR 2 Signaling/Media decoupling: grace periods, resumeIfActive, attachExisting, relay restart & cross-device takeover
    {
      const gRelay = createRelayServer({
        accessKey: 'secret-room-key',
        gracePeriodMs: 250,
      });
      await new Promise((resolve) => gRelay.server.listen(0, '127.0.0.1', resolve));
      const gAddr = gRelay.server.address();
      const gWsUrl = `ws://127.0.0.1:${gAddr.port}/ws/signaling`;

      try {
        const gHostId = 'decouplehost1';
        const gHostSecret = crypto.randomBytes(24).toString('hex');
        const gTokA = crypto.randomBytes(16).toString('hex');
        const gTokB = crypto.randomBytes(16).toString('hex');

        const gh1 = await openWs(gWsUrl);
        const gc1P = nextMsg(gh1, (m) => m.type === 'host:created');
        gh1.send(
          JSON.stringify({
            type: 'host:create',
            protoVersion: 2,
            hostId: gHostId,
            hostSecret: gHostSecret,
            accessKey: 'secret-room-key',
            hostLabel: 'Decouple-PC',
          })
        );
        const gc1 = await gc1P;

        const gcl1 = await openWs(gWsUrl);
        const gReqP = nextMsg(gh1, (m) => m.type === 'host:approval_request');
        gcl1.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            code: gc1.code,
            deviceLabel: 'Phone-A',
          })
        );
        await gReqP;
        const gAppP = nextMsg(gcl1, (m) => m.type === 'client:approved');
        gh1.send(
          JSON.stringify({
            type: 'host:approval_decision',
            approved: true,
            mode: 'full_control',
            sessionToken: gTokA,
          })
        );
        await gAppP;

        // 9a. Unplanned host WS drop within grace period keeps client alive, resumeIfActive resumes room
        let clientSawClosedDuringGrace = false;
        const onClientMsg9a = (raw) => {
          const m = JSON.parse(raw.toString('utf8'));
          if (m.type === 'session:closed') clientSawClosedDuringGrace = true;
        };
        gcl1.on('message', onClientMsg9a);
        gh1.close();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(clientSawClosedDuringGrace, false);
        gcl1.off('message', onClientMsg9a);

        const gh2 = await openWs(gWsUrl);
        const gResumedP = nextMsg(gcl1, (m) => m.type === 'session:signaling_resumed');
        const gh2CreatedP = nextMsg(gh2, (m) => m.type === 'host:created');
        gh2.send(
          JSON.stringify({
            type: 'host:create',
            protoVersion: 2,
            hostId: gHostId,
            hostSecret: gHostSecret,
            accessKey: 'secret-room-key',
            resumeIfActive: true,
          })
        );
        assert.equal((await gResumedP).role, 'host');
        assert.equal((await gh2CreatedP).resumedActiveClient, true);

        const offerRelayP = nextMsg(gh2, (m) => m.type === 'rtc:offer');
        gcl1.send(JSON.stringify({ type: 'rtc:offer', sdp: 'after-host-resume' }));
        assert.equal((await offerRelayP).sdp, 'after-host-resume');

        // 9b. Unplanned client WS drop within grace period -> attachExisting: true + Desktop reattached: true
        let hostSawDisconnectDuringGrace = false;
        const onHostMsg9b = (raw) => {
          const m = JSON.parse(raw.toString('utf8'));
          if (m.type === 'host:client_disconnected') hostSawDisconnectDuringGrace = true;
        };
        gh2.on('message', onHostMsg9b);
        gcl1.close();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(hostSawDisconnectDuringGrace, false);
        gh2.off('message', onHostMsg9b);

        const gcl2 = await openWs(gWsUrl);
        const verifyAttachP = nextMsg(gh2, (m) => m.type === 'host:verify_token');
        gcl2.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            hostId: gHostId,
            sessionToken: gTokA,
            attachExisting: true,
            deviceLabel: 'Phone-A',
          })
        );
        const verifyAttach = await verifyAttachP;
        assert.equal(verifyAttach.attachExisting, true);

        const gcl2AppP = nextMsg(gcl2, (m) => m.type === 'client:approved');
        const hostReattP = nextMsg(gh2, (m) => m.type === 'host:client_reattached');
        gh2.send(
          JSON.stringify({
            type: 'host:token_verified',
            verifyId: verifyAttach.verifyId,
            approved: true,
            reattached: true,
            mode: 'full_control',
          })
        );
        const gcl2App = await gcl2AppP;
        assert.equal(gcl2App.reattached, true);
        assert.equal((await hostReattP).mode, 'full_control');

        const iceOfferP = nextMsg(gh2, (m) => m.type === 'rtc:offer');
        gcl2.send(JSON.stringify({ type: 'rtc:offer', sdp: 'ice-restart-sdp', iceRestart: true }));
        const iceOffer = await iceOfferP;
        assert.equal(iceOffer.iceRestart, true);
        assert.equal(iceOffer.sdp, 'ice-restart-sdp');

        // 9c. Cross-device takeover with DIFFERENT token -> Desktop replies reattached: false -> kicks gcl2
        const gcl3 = await openWs(gWsUrl);
        const verifyTakeoverP = nextMsg(gh2, (m) => m.type === 'host:verify_token');
        gcl3.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            hostId: gHostId,
            sessionToken: gTokB,
            attachExisting: true,
            deviceLabel: 'Phone-B',
          })
        );
        const verifyTakeover = await verifyTakeoverP;
        const gcl2KickedP = nextMsg(gcl2, (m) => m.type === 'session:closed');
        const gcl3AppP = nextMsg(gcl3, (m) => m.type === 'client:approved');
        const hostReconnTakeoverP = nextMsg(gh2, (m) => m.type === 'host:client_reconnected');
        gh2.send(
          JSON.stringify({
            type: 'host:token_verified',
            verifyId: verifyTakeover.verifyId,
            approved: true,
            reattached: false,
            mode: 'view_only',
          })
        );
        await gcl2KickedP;
        assert.equal((await gcl3AppP).reattached, false);
        assert.equal((await hostReconnTakeoverP).deviceLabel, 'Phone-B');

        // 9d. Explicit session:close cleans up immediately (no grace wait)
        const immediateClosedP = nextMsg(gcl3, (m) => m.type === 'session:closed');
        gh2.send(JSON.stringify({ type: 'session:close', reason: 'manual_stop' }));
        assert.equal((await immediateClosedP).reason, 'manual_stop');

        // 9e. Unplanned disconnect past gracePeriodMs fires timeout cleanup
        const gcl4 = await openWs(gWsUrl);
        const v4P = nextMsg(gh2, (m) => m.type === 'host:verify_token');
        gcl4.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            hostId: gHostId,
            sessionToken: gTokB,
          })
        );
        const v4 = await v4P;
        const app4P = nextMsg(gcl4, (m) => m.type === 'client:approved');
        gh2.send(
          JSON.stringify({
            type: 'host:token_verified',
            verifyId: v4.verifyId,
            approved: true,
            mode: 'full_control',
          })
        );
        await app4P;
        const hostTimeoutP = nextMsg(gh2, (m) => m.type === 'host:client_disconnected');
        gcl4.close();
        const hostTimeout = await hostTimeoutP;
        assert.match(hostTimeout.reason, /超时/);

        gcl2.close();
        gcl3.close();
        gh2.close();
      } finally {
        await gRelay.close();
      }

      // 9f. Simulated relay restart (empty in-memory roomsByHostId) still allows authoritative reattach
      const gRelayRestarted = createRelayServer({ accessKey: 'secret-room-key', gracePeriodMs: 250 });
      await new Promise((resolve) => gRelayRestarted.server.listen(0, '127.0.0.1', resolve));
      const rAddr = gRelayRestarted.server.address();
      const rWsUrl = `ws://127.0.0.1:${rAddr.port}/ws/signaling`;
      try {
        const rh = await openWs(rWsUrl);
        const rcP = nextMsg(rh, (m) => m.type === 'host:created');
        rh.send(
          JSON.stringify({
            type: 'host:create',
            protoVersion: 2,
            hostId: 'restartedhost1',
            hostSecret: crypto.randomBytes(24).toString('hex'),
            accessKey: 'secret-room-key',
            resumeIfActive: true,
          })
        );
        await rcP;

        const rcl = await openWs(rWsUrl);
        const rvP = nextMsg(rh, (m) => m.type === 'host:verify_token');
        rcl.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            hostId: 'restartedhost1',
            sessionToken: crypto.randomBytes(16).toString('hex'),
            attachExisting: true,
          })
        );
        const rv = await rvP;
        const rclAppP = nextMsg(rcl, (m) => m.type === 'client:approved');
        const rhReattP = nextMsg(rh, (m) => m.type === 'host:client_reattached');
        rh.send(
          JSON.stringify({
            type: 'host:token_verified',
            verifyId: rv.verifyId,
            approved: true,
            reattached: true,
            mode: 'full_control',
          })
        );
        assert.equal((await rclAppP).reattached, true);
        assert.equal((await rhReattP).mode, 'full_control');
        rcl.close();
        rh.close();
      } finally {
        await gRelayRestarted.close();
      }
    }

    // 10. PR 3 client:probe_hosts (online/busy/offline, 16-ID cap, zero metadata leak, independent rate-limit bucket)
    {
      const pRelay = createRelayServer({ probeRateLimitMax: 3, gracePeriodMs: 250 });
      await new Promise((resolve) => pRelay.server.listen(0, '127.0.0.1', resolve));
      const pAddr = pRelay.server.address();
      const pWsUrl = `ws://127.0.0.1:${pAddr.port}/ws/signaling`;
      try {
        const ph1 = await openWs(pWsUrl);
        const pc1P = nextMsg(ph1, (m) => m.type === 'host:created');
        ph1.send(
          JSON.stringify({
            type: 'host:create',
            protoVersion: 2,
            hostId: 'probehost01',
            hostSecret: 'secret_probe_host_01_abcdef123456',
            hostLabel: 'SecretIdleMachine',
          })
        );
        const pc1 = await pc1P;

        const ph2 = await openWs(pWsUrl);
        const pc2P = nextMsg(ph2, (m) => m.type === 'host:created');
        ph2.send(
          JSON.stringify({
            type: 'host:create',
            protoVersion: 2,
            hostId: 'probehost02',
            hostSecret: 'secret_probe_host_02_abcdef123456',
            hostLabel: 'SecretBusyMachine',
          })
        );
        await pc2P;

        const pClient = await openWs(pWsUrl);
        const vBusyP = nextMsg(ph2, (m) => m.type === 'host:verify_token');
        pClient.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            hostId: 'probehost02',
            sessionToken: crypto.randomBytes(16).toString('hex'),
          })
        );
        const vBusy = await vBusyP;
        const appBusyP = nextMsg(pClient, (m) => m.type === 'client:approved');
        ph2.send(
          JSON.stringify({
            type: 'host:token_verified',
            verifyId: vBusy.verifyId,
            approved: true,
            mode: 'full_control',
          })
        );
        await appBusyP;

        // 10a. Probe 19 IDs (with duplicate) -> truncated to 16, accurate online/busy, zero hostLabel/secret/code leak
        const prober = await openWs(pWsUrl);
        const status1P = nextMsg(prober, (m) => m.type === 'client:hosts_status');
        const manyIds = ['probehost01', 'probehost02', 'probehost02', 'offlinehost03'];
        for (let i = 0; i < 16; i += 1) manyIds.push(`extrahost_${i}`);
        prober.send(JSON.stringify({ type: 'client:probe_hosts', hostIds: manyIds }));
        const status1 = await status1P;
        const keys = Object.keys(status1.hosts || {});
        assert.equal(keys.length, 16);
        assert.deepEqual(status1.hosts.probehost01, { online: true, busy: false });
        assert.deepEqual(status1.hosts.probehost02, { online: true, busy: true });
        assert.deepEqual(status1.hosts.offlinehost03, { online: false, busy: false });
        const serialized = JSON.stringify(status1);
        assert.ok(!serialized.includes('SecretIdleMachine'));
        assert.ok(!serialized.includes('SecretBusyMachine'));
        assert.ok(!serialized.includes('secret_probe_host'));
        assert.ok(!serialized.includes(pc1.code));

        // 10b. Exhaust probeRateLimitMax (3 allowed -> 4th returns PROBE_RATE_LIMITED) without blocking client:join
        const status2P = nextMsg(prober, (m) => m.type === 'client:hosts_status');
        prober.send(JSON.stringify({ type: 'client:probe_hosts', hostIds: ['probehost01'] }));
        await status2P;
        const status3P = nextMsg(prober, (m) => m.type === 'client:hosts_status');
        prober.send(JSON.stringify({ type: 'client:probe_hosts', hostIds: ['probehost01'] }));
        await status3P;
        const probeErrP = nextMsg(prober, (m) => m.type === 'error');
        prober.send(JSON.stringify({ type: 'client:probe_hosts', hostIds: ['probehost01'] }));
        const probeErr = await probeErrP;
        assert.equal(probeErr.code, 'PROBE_RATE_LIMITED');

        const joiner = await openWs(pWsUrl);
        const waitP = nextMsg(joiner, (m) => m.type === 'client:waiting_approval');
        joiner.send(JSON.stringify({ type: 'client:join', code: pc1.code, deviceLabel: 'PostProbeJoiner' }));
        const waitMsg = await waitP;
        assert.equal(waitMsg.type, 'client:waiting_approval');

        joiner.close();
        prober.close();
        pClient.close();
        ph1.close();
        ph2.close();
      } finally {
        await pRelay.close();
      }
    }

    // 11. Ephemeral one-time support: no token, code burned, abnormal disconnect skips grace period
    {
      const eRelay = createRelayServer({
        gracePeriodMs: 15000,
      });
      await new Promise((resolve) => eRelay.server.listen(0, '127.0.0.1', resolve));
      const eAddr = eRelay.server.address();
      const eWsUrl = `ws://127.0.0.1:${eAddr.port}/ws/signaling`;
      try {
        const eHost = await openWs(eWsUrl);
        const eCreatedP = nextMsg(eHost, (m) => m.type === 'host:created');
        eHost.send(
          JSON.stringify({
            type: 'host:create',
            protoVersion: 2,
            hostId: 'ephemeralhost01',
            hostSecret: 'secret_ephemeral_host_01_abcdef123456',
            hostLabel: 'EphemeralPC',
          })
        );
        const eCreated = await eCreatedP;

        const eClient = await openWs(eWsUrl);
        const eReqP = nextMsg(eHost, (m) => m.type === 'host:approval_request');
        const eWaitP = nextMsg(eClient, (m) => m.type === 'client:waiting_approval');
        eClient.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            code: eCreated.code,
            sessionKind: 'ephemeral',
            deviceLabel: 'HelperLaptop',
          })
        );
        const eReq = await eReqP;
        await eWaitP;
        assert.equal(eReq.client.sessionKind, 'ephemeral');

        const eApprovedP = nextMsg(eClient, (m) => m.type === 'client:approved');
        const eRotatedP = nextMsg(eHost, (m) => m.type === 'host:code_rotated');
        eHost.send(
          JSON.stringify({
            type: 'host:approval_decision',
            approved: true,
            mode: 'full_control',
            ephemeral: true,
            capabilities: { fileTransfer: false, clipboardSync: false },
          })
        );
        const [eApproved, eRotated] = await Promise.all([eApprovedP, eRotatedP]);
        assert.equal(eApproved.ephemeral, true);
        assert.equal(eApproved.sessionToken, undefined);
        assert.deepEqual(eApproved.capabilities, {
          fileTransfer: false,
          clipboardSync: false,
          agentBridge: 'off',
          agentWssFallback: false,
        });
        assert.equal(eRotated.reason, 'ephemeral_consumed');
        assert.notEqual(eRotated.code, eCreated.code);

        // Ephemeral sessions MUST strictly reject agent:e2ee_init and agent:e2ee_frame
        const sampleJwk = {
          kty: 'EC',
          crv: 'P-256',
          x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        };
        const eE2eeErrP = nextMsg(eClient, (m) => m.type === 'error');
        eClient.send(
          JSON.stringify({
            type: 'agent:e2ee_init',
            pubKeyJwk: sampleJwk,
            saltB64: 'AAAAAAAAAAAAAAAAAAAAAA==',
          })
        );
        const eE2eeErr = await eE2eeErrP;
        assert.match(eE2eeErr.message, /ephemeral/i);

        // Abnormal client disconnect must immediately notify host without waiting 15s grace period
        const eHostDiscP = nextMsg(eHost, (m) => m.type === 'host:client_disconnected', 1500);
        eClient.terminate();
        await eHostDiscP;

        // Burned old code must be rejected
        const eReplay = await openWs(eWsUrl);
        const eReplayErrP = nextMsg(eReplay, (m) => m.type === 'error');
        eReplay.send(JSON.stringify({ type: 'client:join', code: eCreated.code }));
        const eReplayErr = await eReplayErrP;
        assert.equal(eReplayErr.type, 'error');

        eReplay.close();
        eHost.close();
      } finally {
        await eRelay.close();
      }
    }

    // 12. E2EE WSS fallback forwarding (approved non-ephemeral only, unapproved blocked, size cap & rate limit)
    {
      const aRelay = createRelayServer({});
      await new Promise((resolve) => aRelay.server.listen(0, '127.0.0.1', resolve));
      const aWsUrl = `ws://127.0.0.1:${aRelay.server.address().port}/ws/signaling`;
      try {
        const aHost = await openWs(aWsUrl);
        const aCreatedP = nextMsg(aHost, (m) => m.type === 'host:created');
        aHost.send(JSON.stringify({ type: 'host:create', hostLabel: 'Agent-E2EE-Host' }));
        const aCreated = await aCreatedP;

        const aClient = await openWs(aWsUrl);
        const aApprovalReqP = nextMsg(aHost, (m) => m.type === 'host:approval_request');
        aClient.send(JSON.stringify({ type: 'client:join', code: aCreated.code, mediaMode: 'data_only' }));
        await aApprovalReqP;

        const sampleJwk = {
          kty: 'EC',
          crv: 'P-256',
          x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        };

        // Unapproved (pending) client MUST be rejected
        const unauthE2eeErrP = nextMsg(aClient, (m) => m.type === 'error');
        aClient.send(
          JSON.stringify({
            type: 'agent:e2ee_init',
            pubKeyJwk: sampleJwk,
            saltB64: 'AAAAAAAAAAAAAAAAAAAAAA==',
          })
        );
        const unauthE2eeErr = await unauthE2eeErrP;
        assert.match(unauthE2eeErr.message, /approved/i);

        // Approve non-ephemeral session with agentWssFallback
        const aApprovedP = nextMsg(aClient, (m) => m.type === 'client:approved');
        aHost.send(
          JSON.stringify({
            type: 'host:approval_decision',
            approved: true,
            mode: 'full_control',
            ephemeral: false,
            capabilities: {
              fileTransfer: true,
              clipboardSync: true,
              agentBridge: 'full',
              agentWssFallback: true,
            },
          })
        );
        const aApproved = await aApprovedP;
        assert.equal(aApproved.capabilities.agentBridge, 'full');
        assert.equal(aApproved.capabilities.agentWssFallback, true);

        // Forward agent:e2ee_init client -> host
        const hostGotInitP = nextMsg(aHost, (m) => m.type === 'agent:e2ee_init');
        aClient.send(
          JSON.stringify({
            type: 'agent:e2ee_init',
            pubKeyJwk: sampleJwk,
            saltB64: 'AAAAAAAAAAAAAAAAAAAAAA==',
          })
        );
        const hostGotInit = await hostGotInitP;
        assert.equal(hostGotInit.saltB64, 'AAAAAAAAAAAAAAAAAAAAAA==');

        // Forward agent:e2ee_frame host -> client
        const clientGotFrameP = nextMsg(aClient, (m) => m.type === 'agent:e2ee_frame');
        aHost.send(
          JSON.stringify({
            type: 'agent:e2ee_frame',
            seq: 1,
            ivB64: 'AAAAAAAAAAAAAAAA',
            ctB64: 'Y2lwaGVydGV4dA==',
          })
        );
        const clientGotFrame = await clientGotFrameP;
        assert.equal(clientGotFrame.seq, 1);
        assert.equal(clientGotFrame.ctB64, 'Y2lwaGVydGV4dA==');

        // Oversized frame (> 96KB ctB64) MUST be rejected
        const oversizeErrP = nextMsg(aClient, (m) => m.type === 'error');
        aClient.send(
          JSON.stringify({
            type: 'agent:e2ee_frame',
            seq: 2,
            ivB64: 'AAAAAAAAAAAAAAAA',
            ctB64: 'A'.repeat(96 * 1024 + 4),
          })
        );
        const oversizeErr = await oversizeErrP;
        assert.match(oversizeErr.message, /size limit/i);

        // Burst of 70 frames in one direction MUST succeed (supports 1MB screenshot/file chunk bursts)
        const hostGotBurst70P = nextMsg(aHost, (m) => m.type === 'agent:e2ee_frame' && m.seq === 170);
        for (let i = 1; i <= 70; i += 1) {
          aClient.send(
            JSON.stringify({
              type: 'agent:e2ee_frame',
              seq: 100 + i,
              ivB64: 'AAAAAAAAAAAAAAAA',
              ctB64: 'Y2lwaGVydGV4dA==',
            })
          );
        }
        const hostGotBurst70 = await hostGotBurst70P;
        assert.equal(hostGotBurst70.seq, 170);

        // Exceeding per-direction burst cap (> 150 frames) MUST trigger rate limit error
        const rateErrP = nextMsg(aClient, (m) => m.type === 'error');
        for (let i = 1; i <= 100; i += 1) {
          aClient.send(
            JSON.stringify({
              type: 'agent:e2ee_frame',
              seq: 300 + i,
              ivB64: 'AAAAAAAAAAAAAAAA',
              ctB64: 'Y2lwaGVydGV4dA==',
            })
          );
        }
        const rateErr = await rateErrP;
        assert.match(rateErr.message, /rate limit/i);

        // Emergency stop MUST immediately revoke agentWssFallback on server
        const stopPermP = nextMsg(aClient, (m) => m.type === 'session:permission_updated');
        aHost.send(JSON.stringify({ type: 'host:emergency_stop' }));
        await stopPermP;
        const postStopErrP = nextMsg(
          aClient,
          (m) => m.type === 'error' && /agentWssFallback/i.test(String(m.message || ''))
        );
        aClient.send(
          JSON.stringify({
            type: 'agent:e2ee_init',
            pubKeyJwk: sampleJwk,
            saltB64: 'AAAAAAAAAAAAAAAAAAAAAA==',
          })
        );
        const postStopErr = await postStopErrP;
        assert.match(postStopErr.message, /agentWssFallback/i);

        aClient.close();
        aHost.close();
      } finally {
        await aRelay.close();
      }
    }

    // 13. v0.15.1 Regression: reconnect capabilities propagation (password + token) & agentWssFallback server gate
    {
      const rRelay = createRelayServer({});
      await new Promise((resolve) => rRelay.server.listen(0, '127.0.0.1', resolve));
      const rWsUrl = `ws://127.0.0.1:${rRelay.server.address().port}/ws/signaling`;
      try {
        const rHostId = 'r151host9988';
        const rHostSecret = crypto.randomBytes(24).toString('hex');
        const rHost = await openWs(rWsUrl);
        const rCreatedP = nextMsg(rHost, (m) => m.type === 'host:created');
        rHost.send(
          JSON.stringify({
            type: 'host:create',
            protoVersion: 2,
            hostId: rHostId,
            hostSecret: rHostSecret,
            hostLabel: 'V0151-Host',
            capabilities: {
              fileTransfer: true,
              clipboardSync: true,
              agentBridge: 'full',
              agentWssFallback: true,
            },
          })
        );
        const rCreated = await rCreatedP;

        const sampleJwk = {
          kty: 'EC',
          crv: 'P-256',
          x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          y: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        };

        // 13a. Password reconnect carries capabilities & allows agent:e2ee_init
        const pwClient = await openWs(rWsUrl);
        const pwChalReqP = nextMsg(rHost, (m) => m.type === 'host:password_challenge_request');
        pwClient.send(JSON.stringify({ type: 'client:join', protoVersion: 2, authMode: 'password', hostId: rHostId }));
        const pwChalReq = await pwChalReqP;
        const pwChalP = nextMsg(pwClient, (m) => m.type === 'client:password_challenge');
        rHost.send(
          JSON.stringify({
            type: 'host:password_challenge_reply',
            challengeId: pwChalReq.challengeId,
            ok: true,
            nonce: 'a1'.repeat(12),
            salt: 'b1'.repeat(8),
            kdf: 'scrypt',
            n: 16384,
            r: 8,
            p: 1,
            dkLen: 32,
          })
        );
        const pwChal = await pwChalP;
        const pwVerifyP = nextMsg(rHost, (m) => m.type === 'host:password_verify');
        pwClient.send(JSON.stringify({ type: 'client:password_response', challengeId: pwChal.challengeId, proof: 'cc'.repeat(32) }));
        const pwVerify = await pwVerifyP;
        const pwApprovedP = nextMsg(pwClient, (m) => m.type === 'client:approved');
        rHost.send(
          JSON.stringify({
            type: 'host:password_verified',
            challengeId: pwVerify.challengeId,
            approved: true,
            mode: 'full_control',
            sessionToken: 'pw-tok-151-12345678',
            capabilities: { fileTransfer: true, clipboardSync: true, agentBridge: 'full', agentWssFallback: true },
          })
        );
        const pwApproved = await pwApprovedP;
        assert.equal(pwApproved.ephemeral, false);
        assert.equal(pwApproved.capabilities.agentBridge, 'full');
        assert.equal(pwApproved.capabilities.agentWssFallback, true);
        const pwHostInitP = nextMsg(rHost, (m) => m.type === 'agent:e2ee_init');
        pwClient.send(JSON.stringify({ type: 'agent:e2ee_init', pubKeyJwk: sampleJwk, saltB64: 'AAAAAAAAAAAAAAAAAAAAAA==' }));
        await pwHostInitP;
        pwClient.close();

        // 13b. Token reconnect (host:token_verified) carries capabilities & allows agent:e2ee_init
        const tokClient = await openWs(rWsUrl);
        const tokVerifyP = nextMsg(rHost, (m) => m.type === 'host:verify_token');
        tokClient.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            hostId: rHostId,
            sessionToken: 'tok-151-verify-12345678',
          })
        );
        const tokVerify = await tokVerifyP;
        const tokApprovedP = nextMsg(tokClient, (m) => m.type === 'client:approved');
        rHost.send(
          JSON.stringify({
            type: 'host:token_verified',
            verifyId: tokVerify.verifyId,
            approved: true,
            mode: 'full_control',
            capabilities: { fileTransfer: true, clipboardSync: true, agentBridge: 'readonly', agentWssFallback: true },
          })
        );
        const tokApproved = await tokApprovedP;
        assert.equal(tokApproved.ephemeral, false);
        assert.equal(tokApproved.capabilities.agentBridge, 'readonly');
        assert.equal(tokApproved.capabilities.agentWssFallback, true);
        const tokHostInitP = nextMsg(rHost, (m) => m.type === 'agent:e2ee_init');
        tokClient.send(JSON.stringify({ type: 'agent:e2ee_init', pubKeyJwk: sampleJwk, saltB64: 'BBBBBBBBBBBBBBBBBBBBBB==' }));
        await tokHostInitP;
        tokClient.close();

        // 13c. Non-ephemeral session with agentWssFallback=false MUST block agent:e2ee_init
        const noWssClient = await openWs(rWsUrl);
        const noWssReqP = nextMsg(rHost, (m) => m.type === 'host:approval_request');
        noWssClient.send(JSON.stringify({ type: 'client:join', code: rCreated.code }));
        await noWssReqP;
        const noWssAppP = nextMsg(noWssClient, (m) => m.type === 'client:approved');
        rHost.send(
          JSON.stringify({
            type: 'host:approval_decision',
            approved: true,
            mode: 'full_control',
            ephemeral: false,
            capabilities: { fileTransfer: true, clipboardSync: true, agentBridge: 'off', agentWssFallback: false },
          })
        );
        const noWssApp = await noWssAppP;
        assert.equal(noWssApp.capabilities.agentWssFallback, false);
        const noWssErrP = nextMsg(noWssClient, (m) => m.type === 'error');
        noWssClient.send(JSON.stringify({ type: 'agent:e2ee_init', pubKeyJwk: sampleJwk, saltB64: 'CCCCCCCCCCCCCCCCCCCCCC==' }));
        const noWssErr = await noWssErrP;
        assert.match(noWssErr.message, /agentWssFallback/i);

        noWssClient.close();
        rHost.close();
      } finally {
        await rRelay.close();
      }
    }

    // 14. v0.16.0 Phase A: Cloudflare Realtime TURN dynamic issuance, caching, single-flight dedup & fallback
    {
      let cfRequestCount = 0;
      let cfFailMode = false;
      let lastAuthHeader = '';
      let lastBodyJson = null;
      const mockCfServer = http.createServer((req, res) => {
        cfRequestCount += 1;
        lastAuthHeader = String(req.headers.authorization || '');
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          try {
            lastBodyJson = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          } catch {
            lastBodyJson = null;
          }
          if (cfFailMode) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'simulated cf outage' }));
            return;
          }
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                iceServers: [
                  {
                    urls: [
                      'turn:turn.cloudflare.com:3478?transport=udp',
                      'turns:turn.cloudflare.com:443?transport=tcp',
                    ],
                    username: 'cf-user-123',
                    credential: 'cf-pass-xyz',
                  },
                ],
              })
            );
          }, 40);
        });
      });
      await new Promise((resolve) => mockCfServer.listen(0, '127.0.0.1', resolve));
      const mockCfUrl = `http://127.0.0.1:${mockCfServer.address().port}/generate-ice-servers`;

      const cfRelay = createRelayServer({
        accessKey: 'cf-relay-key',
        cloudflareTurnKeyId: 'cf-key-id-01',
        cloudflareTurnApiToken: 'super-secret-cf-token',
        cloudflareTurnTtlSec: 3600,
        cloudflareTurnEndpoint: mockCfUrl,
        warmupCloudflareTurn: false,
      });
      await new Promise((resolve) => cfRelay.server.listen(0, '127.0.0.1', resolve));
      const cfHttpBase = `http://127.0.0.1:${cfRelay.server.address().port}`;
      const cfWsUrl = `ws://127.0.0.1:${cfRelay.server.address().port}/ws/signaling`;
      try {
        // 14a. /health reports turnProvider='cloudflare' and NEVER leaks token or credentials
        const healthResp = await fetch(`${cfHttpBase}/health`);
        const healthText = await healthResp.text();
        assert.equal(healthResp.status, 200);
        assert.equal(healthText.includes('super-secret-cf-token'), false, '/health must never leak CF API token');
        assert.equal(healthText.includes('cf-pass-xyz'), false, '/health must never leak TURN credential');
        const healthJson = JSON.parse(healthText);
        assert.equal(healthJson.hasTurn, true);
        assert.equal(healthJson.turnProvider, 'cloudflare');
        assert.equal(healthJson.requiresAccessKey, true);

        // 14b. Concurrent /api/ice calls hit CF endpoint ONLY ONCE (single-flight + cache) & keep domestic STUN first
        const [r1, r2, r3, r4] = await Promise.all([
          fetch(`${cfHttpBase}/api/ice`, { headers: { 'X-AirDesk-Access-Key': 'cf-relay-key' } }),
          fetch(`${cfHttpBase}/api/ice`, { headers: { 'X-AirDesk-Access-Key': 'cf-relay-key' } }),
          fetch(`${cfHttpBase}/api/ice`, { headers: { 'X-AirDesk-Access-Key': 'cf-relay-key' } }),
          fetch(`${cfHttpBase}/api/ice`, { headers: { 'X-AirDesk-Access-Key': 'cf-relay-key' } }),
        ]);
        assert.equal(r1.status, 200);
        assert.equal(cfRequestCount, 1, 'Concurrent /api/ice requests must deduplicate CF TURN fetches');
        assert.equal(lastAuthHeader, 'Bearer super-secret-cf-token');
        assert.equal(lastBodyJson && lastBodyJson.ttl, 3600);
        const iceBody = await r1.json();
        await Promise.all([r2.json(), r3.json(), r4.json()]);
        assert.equal(iceBody.turnProvider, 'cloudflare');
        assert.ok(Array.isArray(iceBody.iceServers) && iceBody.iceServers.length >= 4);
        assert.match(String(iceBody.iceServers[0].urls), /^stun:/, 'Domestic STUN must appear before Cloudflare TURN');
        const cfEntry = iceBody.iceServers.find((s) => s.username === 'cf-user-123');
        assert.ok(cfEntry && cfEntry.credential === 'cf-pass-xyz', 'Cloudflare TURN entry must be merged');

        // 14c. host:create receives cached Cloudflare TURN + domestic STUN without re-hitting CF API
        const cfHost = await openWs(cfWsUrl);
        const cfCreatedP = nextMsg(cfHost, (m) => m.type === 'host:created');
        cfHost.send(JSON.stringify({ type: 'host:create', accessKey: 'cf-relay-key', hostLabel: 'CF-Host' }));
        const cfCreated = await cfCreatedP;
        assert.ok(cfCreated.iceServers.some((s) => s.username === 'cf-user-123'));
        assert.equal(cfRequestCount, 1, 'Warm cache must be reused by host:create');
        cfHost.close();
      } finally {
        await cfRelay.close();
      }

      // 14d. Cloudflare API 500 outage gracefully falls back to domestic STUN without failing /api/ice
      cfFailMode = true;
      const cfFallbackRelay = createRelayServer({
        cloudflareTurnKeyId: 'cf-key-id-02',
        cloudflareTurnApiToken: 'super-secret-cf-token-2',
        cloudflareTurnEndpoint: mockCfUrl,
        warmupCloudflareTurn: false,
      });
      await new Promise((resolve) => cfFallbackRelay.server.listen(0, '127.0.0.1', resolve));
      const cfFbHttp = `http://127.0.0.1:${cfFallbackRelay.server.address().port}`;
      try {
        const fbIceResp = await fetch(`${cfFbHttp}/api/ice`);
        assert.equal(fbIceResp.status, 200);
        const fbIce = await fbIceResp.json();
        assert.ok(fbIce.ok === true && Array.isArray(fbIce.iceServers) && fbIce.iceServers.length >= 3);
        assert.match(String(fbIce.iceServers[0].urls), /^stun:/);
      } finally {
        await cfFallbackRelay.close();
        await new Promise((resolve) => mockCfServer.close(resolve));
      }
    }

    // 15. v0.17.0 Phase B: agentBridge='confirm' passes through on manual approval & trusted reconnect, locked to 'off' on ephemeral
    {
      const cRelay = createRelayServer({});
      await new Promise((resolve) => cRelay.server.listen(0, '127.0.0.1', resolve));
      const cWsUrl = `ws://127.0.0.1:${cRelay.server.address().port}/ws/signaling`;
      try {
        const cHostId = 'confirmhost01';
        const cHostSecret = crypto.randomBytes(24).toString('hex');
        const cHost = await openWs(cWsUrl);
        const cCreatedP = nextMsg(cHost, (m) => m.type === 'host:created');
        cHost.send(
          JSON.stringify({
            type: 'host:create',
            protoVersion: 2,
            hostLabel: 'Confirm-Host',
            hostId: cHostId,
            hostSecret: cHostSecret,
            capabilities: { fileTransfer: true, clipboardSync: true, agentBridge: 'confirm', agentWssFallback: true },
          })
        );
        const cCreated = await cCreatedP;

        // 15a. Manual approval with confirm mode
        const cClient1 = await openWs(cWsUrl);
        const req1P = nextMsg(cHost, (m) => m.type === 'host:approval_request');
        cClient1.send(JSON.stringify({ type: 'client:join', protoVersion: 2, code: cCreated.code, deviceLabel: 'Confirm-Viewer-1' }));
        const req1 = await req1P;
        const app1P = nextMsg(cClient1, (m) => m.type === 'client:approved');
        cHost.send(
          JSON.stringify({
            type: 'host:approval_decision',
            requestId: req1.requestId,
            approved: true,
            mode: 'full_control',
            ephemeral: false,
            capabilities: { fileTransfer: true, clipboardSync: true, agentBridge: 'confirm', agentWssFallback: true },
          })
        );
        const app1 = await app1P;
        assert.equal(app1.capabilities.agentBridge, 'confirm');
        assert.equal(app1.capabilities.agentWssFallback, true);
        const disc1P = nextMsg(cHost, (m) => m.type === 'host:client_disconnected');
        cClient1.send(JSON.stringify({ type: 'session:close', reason: 'test_done' }));
        await disc1P;
        cClient1.close();

        // 15b. Trusted reconnect inherits confirm mode & agentWssFallback
        const cClient2 = await openWs(cWsUrl);
        const verifyP = nextMsg(cHost, (m) => m.type === 'host:verify_token');
        cClient2.send(
          JSON.stringify({
            type: 'client:join',
            protoVersion: 2,
            hostId: cHostId,
            sessionToken: 'confirm-tok-017-12345678',
            deviceLabel: 'Confirm-Viewer-2',
          })
        );
        const verifyMsg = await verifyP;
        const app2P = nextMsg(cClient2, (m) => m.type === 'client:approved');
        cHost.send(
          JSON.stringify({
            type: 'host:token_verified',
            verifyId: verifyMsg.verifyId,
            approved: true,
            mode: 'full_control',
            capabilities: { fileTransfer: true, clipboardSync: true, agentBridge: 'confirm', agentWssFallback: true },
          })
        );
        const app2 = await app2P;
        assert.equal(app2.capabilities.agentBridge, 'confirm');
        assert.equal(app2.capabilities.agentWssFallback, true);
        const disc2P = nextMsg(cHost, (m) => m.type === 'host:client_disconnected');
        cClient2.send(JSON.stringify({ type: 'session:close', reason: 'test_done' }));
        await disc2P;
        cClient2.close();

        // 15c. Ephemeral approval MUST force confirm -> off & agentWssFallback -> false
        const cClient3 = await openWs(cWsUrl);
        const req3P = nextMsg(cHost, (m) => m.type === 'host:approval_request');
        cClient3.send(JSON.stringify({ type: 'client:join', protoVersion: 2, code: cCreated.code, deviceLabel: 'Ephemeral-Guest' }));
        const req3 = await req3P;
        const app3P = nextMsg(cClient3, (m) => m.type === 'client:approved');
        cHost.send(
          JSON.stringify({
            type: 'host:approval_decision',
            requestId: req3.requestId,
            approved: true,
            mode: 'full_control',
            ephemeral: true,
            capabilities: { fileTransfer: true, clipboardSync: true, agentBridge: 'confirm', agentWssFallback: true },
          })
        );
        const app3 = await app3P;
        assert.equal(app3.ephemeral, true);
        assert.equal(app3.capabilities.agentBridge, 'off', 'Ephemeral session must lock confirm to off');
        assert.equal(app3.capabilities.agentWssFallback, false);
        cClient3.close();
        cHost.close();
      } finally {
        await cRelay.close();
      }
    }

    // 16. v0.19.1: VPN-agnostic DoH TURN IP expansion & Fake-IP/CGNAT rejection
    {
      assert.equal(isPublicIpv4Literal('141.101.90.1'), true);
      assert.equal(isPublicIpv4Literal('8.8.8.8'), true);
      for (const bad of [
        '198.18.1.10',
        '198.19.255.1',
        '100.64.0.1',
        '100.127.63.64',
        '192.168.1.1',
        '10.0.0.1',
        '172.16.0.1',
        '127.0.0.1',
        '169.254.1.1',
        '224.0.0.1',
        'turn.cloudflare.com',
        '',
      ]) {
        assert.equal(isPublicIpv4Literal(bad), false, `expected ${bad} to be rejected`);
      }

      const expanded = expandIceServersWithResolvedIps(
        [
          {
            urls: [
              'stun:stun.cloudflare.com:3478',
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turn:turn.cloudflare.com:3478?transport=tcp',
              'turns:turn.cloudflare.com:5349?transport=tcp',
            ],
            username: 'u1',
            credential: 'c1',
          },
        ],
        {
          'turn.cloudflare.com': ['198.18.1.10', '100.64.0.1', '141.101.90.1'],
        }
      );
      assert.equal(expanded.length, 1);
      assert.equal(expanded[0].username, 'u1');
      assert.equal(expanded[0].credential, 'c1');
      assert.ok(expanded[0].urls.includes('turn:turn.cloudflare.com:3478?transport=udp'));
      assert.ok(expanded[0].urls.includes('turn:141.101.90.1:3478?transport=udp'));
      assert.ok(expanded[0].urls.includes('turn:141.101.90.1:3478?transport=tcp'));
      assert.ok(expanded[0].urls.includes('turns:turn.cloudflare.com:5349?transport=tcp'));
      assert.ok(
        !expanded[0].urls.some((u) => u.startsWith('turns:141.101.90.1')),
        'turns: must stay hostname-only for TLS SNI/certificate validation'
      );
      assert.ok(
        !expanded[0].urls.some((u) => u.includes('198.18.1.10') || u.includes('100.64.0.1')),
        'Fake-IP and CGNAT IPs must never be injected into ICE URLs'
      );

      let dohCalls = 0;
      const dohRelay = createRelayServer({
        stunUrls: 'stun:stun.miwifi.com:3478',
        turnUrls: 'turn:turn.cloudflare.com:3478?transport=udp,turns:turn.cloudflare.com:5349?transport=tcp',
        turnUsername: 'demo-user',
        turnCredential: 'demo-pass',
        resolveTurnHostIps: async (host) => {
          dohCalls += 1;
          assert.equal(host, 'turn.cloudflare.com');
          await new Promise((res) => setTimeout(res, 25));
          return ['198.18.1.10', '141.101.90.1'];
        },
      });
      await new Promise((resolve) => dohRelay.server.listen(0, '127.0.0.1', resolve));
      const dohHttp = `http://127.0.0.1:${dohRelay.server.address().port}`;
      try {
        const [ice1, ice2, ice3] = await Promise.all([
          fetch(`${dohHttp}/api/ice`).then((r) => r.json()),
          fetch(`${dohHttp}/api/ice`).then((r) => r.json()),
          fetch(`${dohHttp}/api/ice`).then((r) => r.json()),
        ]);
        assert.equal(ice1.ok, true);
        assert.equal(ice2.ok, true);
        assert.equal(ice3.ok, true);
        assert.equal(dohCalls, 1, 'Concurrent DoH host resolutions must be single-flight deduplicated and cached');
        const allUrls = ice1.iceServers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
        assert.ok(allUrls.includes('turn:turn.cloudflare.com:3478?transport=udp'));
        assert.ok(allUrls.includes('turn:141.101.90.1:3478?transport=udp'));
        assert.ok(allUrls.includes('turns:turn.cloudflare.com:5349?transport=tcp'));
        assert.ok(!allUrls.some((u) => u.includes('198.18.1.10')));
      } finally {
        await dohRelay.close();
      }

      // Throwing DoH resolver must degrade gracefully without breaking /api/ice
      const errDohRelay = createRelayServer({
        stunUrls: 'stun:stun.miwifi.com:3478',
        turnUrls: 'turn:turn.cloudflare.com:3478?transport=udp',
        turnUsername: 'demo-user',
        turnCredential: 'demo-pass',
        resolveTurnHostIps: async () => {
          throw new Error('simulated doh offline');
        },
      });
      await new Promise((resolve) => errDohRelay.server.listen(0, '127.0.0.1', resolve));
      const errDohHttp = `http://127.0.0.1:${errDohRelay.server.address().port}`;
      try {
        const iceErr = await fetch(`${errDohHttp}/api/ice`).then((r) => r.json());
        assert.equal(iceErr.ok, true);
        const allUrls = iceErr.iceServers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
        assert.ok(allUrls.includes('turn:turn.cloudflare.com:3478?transport=udp'));
      } finally {
        await errDohRelay.close();
      }
    }

    // 17. v0.20.0 Milestone 0: macAddress passthrough on trusted approval/token/password & strict ephemeral strip
    {
      assert.equal(sanitizeOptionalMac('aa:bb:cc:dd:ee:ff'), 'AA:BB:CC:DD:EE:FF');
      assert.equal(sanitizeOptionalMac(' 12:34:56:78:9a:bc '), '12:34:56:78:9A:BC');
      assert.equal(sanitizeOptionalMac('00:00:00:00:00:00'), '');
      assert.equal(sanitizeOptionalMac('FF:FF:FF:FF:FF:FF'), '');
      assert.equal(sanitizeOptionalMac('invalid-mac'), '');
      assert.equal(sanitizeOptionalMac(null), '');

      const macHostWs = await openWs(baseWs);
      const macHostId = 'host-mac-test-01';
      const macCreatedP = nextMsg(macHostWs, (m) => m.type === 'host:created');
      macHostWs.send(
        JSON.stringify({
          type: 'host:create',
          protoVersion: 2,
          hostLabel: 'MAC-Test-PC',
          hostId: macHostId,
          hostSecret: 'sec-mac-test-0123456789abcdef',
          accessKey: 'secret-room-key',
        })
      );
      const macCreated = await macCreatedP;

      // 17a. Trusted host:approval_decision forwards valid MAC (normalized uppercase)
      const c1 = await openWs(baseWs);
      const req1P = nextMsg(macHostWs, (m) => m.type === 'host:approval_request');
      c1.send(JSON.stringify({ type: 'client:join', protoVersion: 2, code: macCreated.code }));
      await req1P;
      const app1P = nextMsg(c1, (m) => m.type === 'client:approved');
      const tok1 = crypto.randomBytes(16).toString('hex');
      macHostWs.send(
        JSON.stringify({
          type: 'host:approval_decision',
          approved: true,
          mode: 'full_control',
          ephemeral: false,
          sessionToken: tok1,
          macAddress: 'a4:bb:6d:12:34:56',
        })
      );
      const app1 = await app1P;
      assert.equal(app1.macAddress, 'A4:BB:6D:12:34:56');
      c1.close();

      // 17b. Ephemeral host:approval_decision MUST strip macAddress even if supplied
      const c2 = await openWs(baseWs);
      const req2P = nextMsg(macHostWs, (m) => m.type === 'host:approval_request');
      c2.send(
        JSON.stringify({
          type: 'client:join',
          protoVersion: 2,
          code: macCreated.code,
          sessionKind: 'ephemeral',
        })
      );
      await req2P;
      const app2P = nextMsg(c2, (m) => m.type === 'client:approved');
      const rotP = nextMsg(macHostWs, (m) => m.type === 'host:code_rotated');
      macHostWs.send(
        JSON.stringify({
          type: 'host:approval_decision',
          approved: true,
          mode: 'view_only',
          ephemeral: true,
          macAddress: 'A4:BB:6D:12:34:56',
        })
      );
      const app2 = await app2P;
      await rotP;
      assert.equal(app2.ephemeral, true);
      assert.equal(app2.macAddress, undefined, 'ephemeral approval must NEVER expose macAddress');
      c2.close();

      // 17c. host:token_verified forwards valid MAC and drops invalid MAC
      const c3 = await openWs(baseWs);
      const verReqP = nextMsg(macHostWs, (m) => m.type === 'host:verify_token');
      c3.send(
        JSON.stringify({
          type: 'client:join',
          protoVersion: 2,
          hostId: macHostId,
          sessionToken: tok1,
        })
      );
      const verReq = await verReqP;
      const app3P = nextMsg(c3, (m) => m.type === 'client:approved');
      macHostWs.send(
        JSON.stringify({
          type: 'host:token_verified',
          verifyId: verReq.verifyId,
          approved: true,
          mode: 'full_control',
          macAddress: '10:20:30:40:50:60',
        })
      );
      const app3 = await app3P;
      assert.equal(app3.macAddress, '10:20:30:40:50:60');
      c3.close();

      // 17d. host:password_verified forwards valid MAC and drops invalid MAC
      const c4 = await openWs(baseWs);
      const chalReqP = nextMsg(macHostWs, (m) => m.type === 'host:password_challenge_request');
      c4.send(
        JSON.stringify({
          type: 'client:join',
          protoVersion: 2,
          authMode: 'password',
          hostId: macHostId,
        })
      );
      const chalReq = await chalReqP;
      const chalMsgP = nextMsg(c4, (m) => m.type === 'client:password_challenge');
      macHostWs.send(
        JSON.stringify({
          type: 'host:password_challenge_reply',
          challengeId: chalReq.challengeId,
          ok: true,
          nonce: 'n9'.repeat(12),
          salt: 's9'.repeat(8),
          kdf: 'scrypt',
          n: 16384,
          r: 8,
          p: 1,
          dkLen: 32,
        })
      );
      await chalMsgP;
      const pwVerP = nextMsg(macHostWs, (m) => m.type === 'host:password_verify');
      c4.send(
        JSON.stringify({
          type: 'client:password_response',
          challengeId: chalReq.challengeId,
          proof: 'cd'.repeat(32),
        })
      );
      const pwVer = await pwVerP;
      const app4P = nextMsg(c4, (m) => m.type === 'client:approved');
      macHostWs.send(
        JSON.stringify({
          type: 'host:password_verified',
          challengeId: pwVer.challengeId,
          approved: true,
          mode: 'full_control',
          sessionToken: crypto.randomBytes(16).toString('hex'),
          macAddress: '00:00:00:00:00:00',
        })
      );
      const app4 = await app4P;
      assert.equal(app4.macAddress, undefined, 'all-zero MAC must be dropped');
      c4.close();

      // 17e. host:password_verified with valid MAC
      const c5 = await openWs(baseWs);
      const chalReq5P = nextMsg(macHostWs, (m) => m.type === 'host:password_challenge_request');
      c5.send(
        JSON.stringify({
          type: 'client:join',
          protoVersion: 2,
          authMode: 'password',
          hostId: macHostId,
        })
      );
      const chalReq5 = await chalReq5P;
      const chalMsg5P = nextMsg(c5, (m) => m.type === 'client:password_challenge');
      macHostWs.send(
        JSON.stringify({
          type: 'host:password_challenge_reply',
          challengeId: chalReq5.challengeId,
          ok: true,
          nonce: 'n8'.repeat(12),
          salt: 's8'.repeat(8),
          kdf: 'scrypt',
          n: 16384,
          r: 8,
          p: 1,
          dkLen: 32,
        })
      );
      await chalMsg5P;
      const pwVer5P = nextMsg(macHostWs, (m) => m.type === 'host:password_verify');
      c5.send(
        JSON.stringify({
          type: 'client:password_response',
          challengeId: chalReq5.challengeId,
          proof: 'ef'.repeat(32),
        })
      );
      const pwVer5 = await pwVer5P;
      const app5P = nextMsg(c5, (m) => m.type === 'client:approved');
      macHostWs.send(
        JSON.stringify({
          type: 'host:password_verified',
          challengeId: pwVer5.challengeId,
          approved: true,
          mode: 'full_control',
          sessionToken: crypto.randomBytes(16).toString('hex'),
          macAddress: 'de:ad:be:ef:01:23',
        })
      );
      const app5 = await app5P;
      assert.equal(app5.macAddress, 'DE:AD:BE:EF:01:23');
      c5.close();
      macHostWs.close();
    }

    // 18. v0.24.0 Batch 0: relayMaxBitrateKbps, engineMode propagation, and session:engine_switch / engine_ready
    {
      const cappedRelay = createRelayServer({
        accessKey: 'dual-mode-key',
        relayMaxBitrateKbps: 20000,
      });
      try {
        await new Promise((resolve) => cappedRelay.server.listen(0, '127.0.0.1', resolve));
        const cappedPort = cappedRelay.server.address().port;
        const cappedWs = `ws://127.0.0.1:${cappedPort}/ws/signaling`;

        const hWs = await openWs(cappedWs);
        const hCreatedP = nextMsg(hWs, (m) => m.type === 'host:created');
        hWs.send(
          JSON.stringify({
            type: 'host:create',
            accessKey: 'dual-mode-key',
            hostLabel: 'MachTestHost',
            hostId: 'machhost01',
            hostSecret: 'mach-secret-0123456789',
            protoVersion: 2,
          })
        );
        const hCreated = await hCreatedP;
        assert.equal(hCreated.relayMaxBitrateKbps, 20000, 'host:created should carry relayMaxBitrateKbps');

        // 18a. Client joins with engineMode: 'mach'
        const cMach = await openWs(cappedWs);
        const reqP = nextMsg(hWs, (m) => m.type === 'host:approval_request');
        cMach.send(
          JSON.stringify({
            type: 'client:join',
            code: hCreated.code,
            deviceLabel: 'MachViewer',
            engineMode: 'mach',
            protoVersion: 2,
          })
        );
        const req = await reqP;
        assert.equal(req.engineMode, 'mach');
        assert.equal(req.client.engineMode, 'mach');

        const appP = nextMsg(cMach, (m) => m.type === 'client:approved');
        hWs.send(
          JSON.stringify({
            type: 'host:approval_decision',
            approved: true,
            mode: 'full_control',
            sessionToken: crypto.randomBytes(16).toString('hex'),
          })
        );
        const app = await appP;
        assert.equal(app.engineMode, 'mach');
        assert.equal(app.relayMaxBitrateKbps, 20000);

        // 18b. Active paired client <-> host engine_switch / engine_ready forwarding
        const switchP = nextMsg(hWs, (m) => m.type === 'session:engine_switch');
        cMach.send(
          JSON.stringify({
            type: 'session:engine_switch',
            engineMode: 'cruise',
            reason: 'user_toggle',
          })
        );
        const switchMsg = await switchP;
        assert.equal(switchMsg.engineMode, 'cruise');
        assert.equal(switchMsg.reason, 'user_toggle');

        const readyP = nextMsg(cMach, (m) => m.type === 'session:engine_ready');
        hWs.send(
          JSON.stringify({
            type: 'session:engine_ready',
            engineMode: 'cruise',
            ok: true,
            hostDisplayFrequency: 144,
          })
        );
        const readyMsg = await readyP;
        assert.equal(readyMsg.engineMode, 'cruise');
        assert.equal(readyMsg.ok, true);
        assert.equal(readyMsg.hostDisplayFrequency, 144);
        assert.equal(readyMsg.relayMaxBitrateKbps, 20000);

        // 18c. Unauthorized / wrong-direction engine_switch is rejected
        const wrongDirErrP = nextMsg(hWs, (m) => m.type === 'error');
        hWs.send(JSON.stringify({ type: 'session:engine_switch', engineMode: 'mach' }));
        const wrongDirErr = await wrongDirErrP;
        assert.match(wrongDirErr.message, /Forbidden/i);

        // 18d. Legacy client omitting engineMode defaults to 'cruise'
        cMach.close();
        await new Promise((r) => setTimeout(r, 80));
        const hWs2 = await openWs(cappedWs);
        const h2CreatedP = nextMsg(hWs2, (m) => m.type === 'host:created');
        hWs2.send(
          JSON.stringify({
            type: 'host:create',
            accessKey: 'dual-mode-key',
            hostLabel: 'LegacyDefaultHost',
            protoVersion: 2,
          })
        );
        const h2Created = await h2CreatedP;
        const cLegacy = await openWs(cappedWs);
        const legacyReqP = nextMsg(hWs2, (m) => m.type === 'host:approval_request');
        cLegacy.send(
          JSON.stringify({
            type: 'client:join',
            code: h2Created.code,
            deviceLabel: 'LegacyClient',
            protoVersion: 2,
          })
        );
        const legacyReq = await legacyReqP;
        assert.equal(legacyReq.engineMode, 'cruise');
        assert.equal(legacyReq.client.engineMode, 'cruise');

        const legacyAppP = nextMsg(cLegacy, (m) => m.type === 'client:approved');
        hWs2.send(JSON.stringify({ type: 'host:approval_decision', approved: true, mode: 'view_only' }));
        const legacyApp = await legacyAppP;
        assert.equal(legacyApp.engineMode, 'cruise');
        assert.equal(legacyApp.relayMaxBitrateKbps, 20000);

        // 19. v0.26.0 hostVideoEncoders forwarding, legacy omission, engine_ready & sanitizer
        const encHost = await openWs(cappedWs);
        const encCreatedP = nextMsg(encHost, (m) => m.type === 'host:created');
        encHost.send(
          JSON.stringify({
            type: 'host:create',
            accessKey: 'dual-mode-key',
            hostLabel: 'HevcHost',
            protoVersion: 2,
            hostVideoEncoders: { hevcHw: true, av1Hw: false, h264Hw: true },
          })
        );
        const encCreated = await encCreatedP;
        const encClient = await openWs(cappedWs);
        const encReqP = nextMsg(encHost, (m) => m.type === 'host:approval_request');
        encClient.send(
          JSON.stringify({
            type: 'client:join',
            code: encCreated.code,
            deviceLabel: 'HevcClient',
            protoVersion: 2,
          })
        );
        await encReqP;
        const encAppP = nextMsg(encClient, (m) => m.type === 'client:approved');
        encHost.send(JSON.stringify({ type: 'host:approval_decision', approved: true, mode: 'view_only' }));
        const encApp = await encAppP;
        assert.deepEqual(encApp.hostVideoEncoders, { hevcHw: true, av1Hw: false, h264Hw: true });
        assert.equal('hostVideoEncoders' in legacyApp, false);

        const encReadyP = nextMsg(encClient, (m) => m.type === 'session:engine_ready');
        encHost.send(
          JSON.stringify({
            type: 'session:engine_ready',
            engineMode: 'cruise',
            ok: true,
            hostVideoEncoders: { hevcHw: 'yes', av1Hw: 1, h264Hw: true, extraJunk: 'x'.repeat(2048) },
          })
        );
        const encReady = await encReadyP;
        assert.deepEqual(encReady.hostVideoEncoders, { hevcHw: false, av1Hw: false, h264Hw: true });
        assert.deepEqual(Object.keys(encReady.hostVideoEncoders).sort(), ['av1Hw', 'h264Hw', 'hevcHw']);

        encClient.close();
        encHost.close();

        // 20. v0.27.0 hostPlatform forwarding, whitelist sanitization & legacy omission
        const platHost = await openWs(cappedWs);
        const platCreatedP = nextMsg(platHost, (m) => m.type === 'host:created');
        platHost.send(
          JSON.stringify({
            type: 'host:create',
            accessKey: 'dual-mode-key',
            hostLabel: 'MacBookHost',
            protoVersion: 2,
            hostPlatform: 'darwin',
          })
        );
        const platCreated = await platCreatedP;
        const platClient = await openWs(cappedWs);
        const platReqP = nextMsg(platHost, (m) => m.type === 'host:approval_request');
        platClient.send(
          JSON.stringify({
            type: 'client:join',
            code: platCreated.code,
            deviceLabel: 'AndroidTablet',
            protoVersion: 2,
          })
        );
        await platReqP;
        const platAppP = nextMsg(platClient, (m) => m.type === 'client:approved');
        platHost.send(JSON.stringify({ type: 'host:approval_decision', approved: true, mode: 'full_control' }));
        const platApp = await platAppP;
        assert.equal(platApp.hostPlatform, 'darwin');
        assert.equal('hostPlatform' in legacyApp, false);

        const platReadyP = nextMsg(platClient, (m) => m.type === 'session:engine_ready');
        platHost.send(
          JSON.stringify({
            type: 'session:engine_ready',
            engineMode: 'mach',
            ok: true,
            hostPlatform: 'invalid_os_injection',
          })
        );
        const platReady = await platReadyP;
        // Invalid value must be ignored; room retains last valid whitelisted hostPlatform ('darwin')
        assert.equal(platReady.hostPlatform, 'darwin');

        platClient.close();
        platHost.close();

        // 21. v0.28.0 hostMachNative forwarding, whitelist sanitization & legacy omission
        const machHost = await openWs(cappedWs);
        const machCreatedP = nextMsg(machHost, (m) => m.type === 'host:created');
        machHost.send(
          JSON.stringify({
            type: 'host:create',
            accessKey: 'dual-mode-key',
            hostLabel: 'Nvenc444Host',
            protoVersion: 2,
            hostPlatform: 'win32',
            hostMachNative: {
              supported: true,
              vendor: 'NVIDIA',
              captureApis: ['dxgi_dd', 'wgc', 'evil_api'],
              hevc444: true,
              hevc10: true,
              hevc420: true,
              h264420: true,
              maxFps: 120,
              junkField: 'x'.repeat(512),
            },
          })
        );
        const machCreated = await machCreatedP;
        const machClient = await openWs(cappedWs);
        const machReqP = nextMsg(machHost, (m) => m.type === 'host:approval_request');
        machClient.send(
          JSON.stringify({
            type: 'client:join',
            code: machCreated.code,
            deviceLabel: 'DesktopViewer444',
            protoVersion: 2,
          })
        );
        await machReqP;
        const machAppP = nextMsg(machClient, (m) => m.type === 'client:approved');
        machHost.send(JSON.stringify({ type: 'host:approval_decision', approved: true, mode: 'full_control' }));
        const machApp = await machAppP;
        assert.deepEqual(machApp.hostMachNative, {
          supported: true,
          vendor: 'nvidia',
          captureApis: ['dxgi_dd', 'wgc'],
          hevc444: true,
          hevc10: true,
          hevc420: true,
          av1444: false,
          av1420: false,
          h264444: false,
          h264420: true,
          maxFps: 120,
        });
        assert.equal('hostMachNative' in legacyApp, false);

        machClient.close();
        machHost.close();
        cLegacy.close();
        hWs2.close();
        hWs.close();
      } finally {
        await cappedRelay.close();
      }
    }

    // 22. v0.28.1 Batch 1 Security Hardening (B3-2, B3-7, B3-11)
    {
      const secRelay = createRelayServer({
        accessKey: 'b1-sec-key',
        trustProxy: true,
        trustProxyHops: 1,
        maxHostRegistry: 2,
        iceRateLimitMax: 3,
        gracePeriodMs: 250,
        enableDohTurnResolution: false,
      });
      await new Promise((resolve) => secRelay.server.listen(0, '127.0.0.1', resolve));
      const sPort = secRelay.server.address().port;
      const sHttp = `http://127.0.0.1:${sPort}`;
      const sWs = `ws://127.0.0.1:${sPort}/ws/signaling`;
      try {
        // 22a. B3-2: Client socket sending host:create MUST be rejected without deleting victim room code
        const victimHost = await openWs(sWs);
        const vCreatedP = nextMsg(victimHost, (m) => m.type === 'host:created');
        victimHost.send(JSON.stringify({ type: 'host:create', accessKey: 'b1-sec-key', hostLabel: 'VictimPC' }));
        const vCreated = await vCreatedP;

        const attackerWs = await openWs(sWs);
        const vReqP = nextMsg(victimHost, (m) => m.type === 'host:approval_request');
        attackerWs.send(JSON.stringify({ type: 'client:join', code: vCreated.code, deviceLabel: 'Attacker' }));
        await vReqP;

        const atkErrP = nextMsg(attackerWs, (m) => m.type === 'error');
        attackerWs.send(JSON.stringify({ type: 'host:create', accessKey: 'b1-sec-key', hostLabel: 'Spoof' }));
        const atkErr = await atkErrP;
        assert.match(atkErr.message, /Forbidden/i, 'B3-2: client socket must not be allowed to send host:create');
        assert.ok(secRelay.roomsByCode.has(vCreated.code), 'B3-2: victim pairing code must remain intact');
        attackerWs.close();
        victimHost.close();

        // 22b. B3-7: Spoofed leftmost X-Forwarded-For MUST NOT bypass rate limit (rightmost hop is used)
        const openWsXff = (xffVal) =>
          new Promise((resolve, reject) => {
            const ws = new WebSocket(sWs, { headers: { 'X-Forwarded-For': xffVal } });
            ws.once('open', () => resolve(ws));
            ws.once('error', reject);
          });
        const realClientIp = '203.0.113.55';
        for (let i = 0; i < 8; i += 1) {
          const w = await openWsXff(`198.51.100.${i + 1}, ${realClientIp}`);
          const eP = nextMsg(w, (m) => m.type === 'error');
          w.send(JSON.stringify({ type: 'client:join', code: '000000' }));
          await eP;
          w.close();
        }
        const blockedWs = await openWsXff(`198.51.100.99, ${realClientIp}`);
        const blockedErrP = nextMsg(blockedWs, (m) => m.type === 'error');
        blockedWs.send(JSON.stringify({ type: 'client:join', code: '000000' }));
        const blockedErr = await blockedErrP;
        assert.match(blockedErr.message, /尝试次数过多/, 'B3-7: spoofing leftmost XFF must still be rate-limited');
        blockedWs.close();

        // 22c. B3-7: /api/ice rate limit enforces 429
        for (let i = 0; i < 3; i += 1) {
          const r = await fetch(`${sHttp}/api/ice`, {
            headers: { 'X-AirDesk-Access-Key': 'b1-sec-key', 'X-Forwarded-For': `1.2.3.${i}, 198.51.100.200` },
          });
          assert.equal(r.status, 200);
        }
        const ice429 = await fetch(`${sHttp}/api/ice`, {
          headers: { 'X-AirDesk-Access-Key': 'b1-sec-key', 'X-Forwarded-For': '9.9.9.9, 198.51.100.200' },
        });
        assert.equal(ice429.status, 429, 'B3-7: /api/ice must enforce per-IP rate limit');

        // 22d. B3-7: maxHostRegistry must never evict online hosts; only evict offline hosts
        const h1 = await openWs(sWs);
        const h1P = nextMsg(h1, (m) => m.type === 'host:created');
        h1.send(JSON.stringify({ type: 'host:create', accessKey: 'b1-sec-key', hostId: 'reg_host_1', hostSecret: '1'.repeat(24) }));
        await h1P;

        const h2 = await openWs(sWs);
        const h2P = nextMsg(h2, (m) => m.type === 'host:created');
        h2.send(JSON.stringify({ type: 'host:create', accessKey: 'b1-sec-key', hostId: 'reg_host_2', hostSecret: '2'.repeat(24) }));
        await h2P;

        const h3Blocked = await openWs(sWs);
        const h3ErrP = nextMsg(h3Blocked, (m) => m.type === 'error');
        h3Blocked.send(JSON.stringify({ type: 'host:create', accessKey: 'b1-sec-key', hostId: 'reg_host_3', hostSecret: '3'.repeat(24) }));
        const h3Err = await h3ErrP;
        assert.equal(h3Err.code, 'REGISTRY_FULL', 'B3-7: must reject 3rd host when all 2 slots are online');
        assert.equal(secRelay.roomsByHostId.has('reg_host_1'), true, 'B3-7: online host 1 must not be evicted');
        h3Blocked.close();

        // Take h1 offline -> h3 should now succeed by evicting offline h1
        h1.close();
        await new Promise((r) => setTimeout(r, 60));
        const h3Ok = await openWs(sWs);
        const h3OkP = nextMsg(h3Ok, (m) => m.type === 'host:created');
        h3Ok.send(JSON.stringify({ type: 'host:create', accessKey: 'b1-sec-key', hostId: 'reg_host_3', hostSecret: '3'.repeat(24) }));
        await h3OkP;
        assert.equal(secRelay.roomsByHostId.has('reg_host_3'), true);
        assert.equal(secRelay.roomsByHostId.has('reg_host_2'), true);

        // 22e. Same WS switching hostId must mark previous room offline so it can be evicted (no permanent ghost online slot)
        const h2SwitchP = nextMsg(h2, (m) => m.type === 'host:created');
        h2.send(JSON.stringify({ type: 'host:create', accessKey: 'b1-sec-key', hostId: 'reg_host_2b', hostSecret: '4'.repeat(24) }));
        await h2SwitchP;
        const oldH2Room = secRelay.roomsByHostId.get('reg_host_2');
        assert.equal(oldH2Room ? oldH2Room.hostWs : null, null, 'B3-7: abandoned room after hostId switch must clear hostWs');
        assert.equal(secRelay.roomsByHostId.has('reg_host_2b'), true);
        h2.close();
        h3Ok.close();
      } finally {
        await secRelay.close();
      }
    }

    console.log('RELAY_SMOKE_TEST_ALL_22_CHECKS_PASSED');
  } finally {
    await relay.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
