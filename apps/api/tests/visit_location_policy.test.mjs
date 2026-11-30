import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyVisitLocation} from '../dist/requests/visit-location-policy.js';

test('nearby requests require a fresh phone fix or a specifically confirmed address', t => {
  const previous = process.env.REQUIRE_CONFIRMED_VISIT_LOCATION;
  process.env.REQUIRE_CONFIRMED_VISIT_LOCATION='true';
  t.after(()=>{if (previous===undefined) delete process.env.REQUIRE_CONFIRMED_VISIT_LOCATION;else process.env.REQUIRE_CONFIRMED_VISIT_LOCATION=previous;});
  const now = Date.parse('2026-11-30T10:00:00Z');
  const phoneFix = {latitude:33.50,longitude:36.25,accuracyMeters:12,capturedAt:new Date(now-10_000).toISOString()};
  const nearby = {latitude:phoneFix.latitude,longitude:phoneFix.longitude,locationSource:'GPS_CONFIRMED'};
  const rejects = (input,mode,code) => assert.throws(()=>verifyVisitLocation(input,mode,now),{response:{code}});
  rejects(nearby,'INSTANT','VISIT_LOCATION_CONFIRMATION_REQUIRED');
  rejects({...nearby,visitLocation:{kind:'PHONE',phoneFix:{...phoneFix,accuracyMeters:101}}},'INSTANT','VISIT_GPS_REFRESH_REQUIRED');
  rejects({...nearby,visitLocation:{kind:'PHONE',phoneFix:{...phoneFix,capturedAt:new Date(now-121_000).toISOString()}}},'INSTANT','VISIT_GPS_REFRESH_REQUIRED');
  rejects({...nearby,latitude:33.55,visitLocation:{kind:'PHONE',phoneFix}},'INSTANT','VISIT_GPS_MISMATCH');
  assert.equal(verifyVisitLocation({...nearby,visitLocation:{kind:'PHONE',phoneFix}},'INSTANT',now),true);
  const address = {...nearby,latitude:33.55,locationSource:'MANUAL_PIN',addressText:'برزة، بجانب المدرسة'};
  rejects({...address,visitLocation:{kind:'ADDRESS'}},'OPEN','VISIT_ADDRESS_LANDMARK_REQUIRED');
  rejects({...address,visitLocation:{kind:'ADDRESS',landmark:'بجانب المدرسة',phoneFix}},'INSTANT','VISIT_ADDRESS_DISTANCE_CONFIRMATION_REQUIRED');
  assert.equal(verifyVisitLocation({...address,visitLocation:{kind:'ADDRESS',landmark:'بجانب المدرسة',phoneFix,confirmedFarAddress:true}},'INSTANT',now),true);
  assert.equal(verifyVisitLocation({...address,visitLocation:{kind:'ADDRESS',landmark:'بجانب المدرسة'}},'OPEN',now),false);
});
