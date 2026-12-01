Offline country and subdivision data: DB-IP IP to City Lite, the newest monthly release (the
image build takes the current UTC month, or the previous one before the current month is out).
Source: https://db-ip.com/db/download/ip-to-city-lite
Copyright DB-IP, distributed under Creative Commons Attribution 4.0:
https://creativecommons.org/licenses/by/4.0/
The image build downloads and bundles the MMDB. Local setup: node scripts/bundle-jurisdiction-data.mjs.
Raw IP addresses are never persisted by the jurisdiction observer.

blocked-ranges.json pins every range a bundled release placed in a blocked jurisdiction. Lookups
check it before the database, so a later release cannot move a pinned address out of the blocked
set. It only grows. The image build and the backend suite refuse a database that blocks a range the
file does not pin; after a monthly refresh run
`node scripts/bundle-jurisdiction-data.mjs && npx ts-node scripts/pin-blocked-ranges.ts`
and commit the file.
