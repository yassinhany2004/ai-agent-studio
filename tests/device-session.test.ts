/**
 * The app's login: a paired phone trades its device token for an account session.
 *
 * This is the whole sign-in story for the Android app - there is no password
 * screen - so the things worth pinning are: the trade works with only the device
 * token, the session it mints is marked as coming from that device, and revoking
 * the device takes that session with it. Anything less and un-pairing a phone
 * would leave it still signed in.
 */
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppServices } from '../server/app';
import { makeTmpDir, rmrf } from './helpers';

const dirs: string[] = [];
const closers: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (closers.length) {
    try {
      await closers.pop()!();
    } catch {
      /* ignore */
    }
  }
  for (const d of dirs.splice(0)) rmrf(d);
});

async function setup(): Promise<AppServices> {
  const dir = makeTmpDir('aias-device-session-');
  dirs.push(dir);
  const app = await createApp({
    dataDir: path.join(dir, 'data'),
    masterKey: 'd'.repeat(64),
    distDir: path.join(dir, 'dist'),
  });
  closers.push(() => app.db.close());
  return app;
}

function cookieFrom(setCookie: string[] | undefined): string {
  return (setCookie || []).map((c) => c.split(';')[0]).filter((c) => c.startsWith('aias_session=')).join('; ');
}

describe('device session (the app login)', () => {
  it('mints an account session from a device token, marks it, and drops it when the device is revoked', async () => {
    const app = await setup();
    const owner = request.agent(app.app);
    await owner
      .post('/api/auth/signup')
      .send({ email: 'owner@example.com', password: 'correct-horse-9', name: 'Owner' })
      .expect(201);

    const code = String((await owner.post('/api/devices/pairing-code').expect(200)).body.code);
    const paired = await request(app.app)
      .post('/api/device/pair')
      .send({ code, name: 'My phone', platform: 'android' })
      .expect(200);
    const deviceId = String(paired.body.deviceId);
    const deviceToken = String(paired.body.token);

    // No account cookie anywhere in this request: the device token is the login.
    const minted = await request(app.app)
      .post('/api/device/session')
      .set('Authorization', `Bearer ${deviceToken}`)
      .expect(200);
    expect(minted.body).toMatchObject({ ok: true, session: { source: 'device', deviceId } });
    expect(minted.body.user.email).toBe('owner@example.com');

    const cookie = cookieFrom(minted.headers['set-cookie'] as unknown as string[]);
    expect(cookie).toContain('aias_session=');

    // The session reads the account the phone was paired to.
    const sessions = await request(app.app).get('/api/sessions').set('Cookie', cookie).expect(200);
    expect(Array.isArray(sessions.body)).toBe(true);

    // It is stored as a device session, not a password one. (The signup left a
    // password session behind too, which is why this looks for the device row.)
    const rows = await app.db.sql
      .prepare("SELECT source, device_id FROM auth_sessions WHERE user_id = ? AND source = 'device'")
      .all(minted.body.user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'device', device_id: deviceId });

    // Un-pairing the phone ends that session: revocation has to be total.
    await owner.delete(`/api/devices/${deviceId}`).expect(200);
    await request(app.app).get('/api/sessions').set('Cookie', cookie).expect(401);
    await request(app.app)
      .post('/api/device/session')
      .set('Authorization', `Bearer ${deviceToken}`)
      .expect(401);
  });

  it('registers the handset from the account itself, so signing in pairs the phone', async () => {
    const app = await setup();
    const client = request.agent(app.app);
    const signup = await client
      .post('/api/auth/signup')
      .send({ email: 'self@example.com', password: 'correct-horse-9', name: 'Self' })
      .expect(201);
    const cookie = cookieFrom(signup.headers['set-cookie'] as unknown as string[]);

    // What the app does straight after a successful sign-in.
    const registered = await request(app.app)
      .post('/api/devices/self')
      .set('Cookie', cookie)
      .send({ key: 'handset-key-1', name: 'Pixel 7', platform: 'android 14', kind: 'phone' })
      .expect(200);
    const device = registered.body;
    expect(device).toMatchObject({ name: 'Pixel 7', created: true });
    expect(String(device.token).length).toBeGreaterThan(20);

    // That token is a device token like any other: it mints the session.
    const minted = await request(app.app)
      .post('/api/device/session')
      .set('Authorization', `Bearer ${device.token}`)
      .expect(200);
    expect(minted.body).toMatchObject({ ok: true, session: { source: 'device', deviceId: device.deviceId } });

    // A second start with the same key updates the row instead of adding one,
    // and does not hand the token out again.
    const again = await request(app.app)
      .post('/api/devices/self')
      .set('Cookie', cookie)
      .send({ key: 'handset-key-1', name: 'Pixel 7', platform: 'android 14', kind: 'phone' })
      .expect(200);
    expect(again.body.deviceId).toBe(device.deviceId);
    expect(again.body.token).toBeNull();

    const list = await client.get('/api/devices').expect(200);
    const rows = (list.body.devices as Array<{ id: string; selfRegistered: boolean }>).filter((d) => d.id === device.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0].selfRegistered).toBe(true);
  });

  it('refuses to mint without a device token, and rate-limits a device that keeps asking', async () => {
    const app = await setup();
    await request(app.app).post('/api/device/session').expect(401);

    const owner = request.agent(app.app);
    await owner
      .post('/api/auth/signup')
      .send({ email: 'owner2@example.com', password: 'correct-horse-9', name: 'Owner' })
      .expect(201);
    const code = String((await owner.post('/api/devices/pairing-code').expect(200)).body.code);
    const paired = await request(app.app)
      .post('/api/device/pair')
      .send({ code, name: 'My phone', platform: 'android' })
      .expect(200);
    const deviceToken = String(paired.body.token);

    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const res = await request(app.app).post('/api/device/session').set('Authorization', `Bearer ${deviceToken}`);
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((code) => code === 200)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});
