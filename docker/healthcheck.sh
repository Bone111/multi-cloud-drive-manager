#!/bin/sh
# Container healthcheck (REQ-P1-3). Uses node fetch since curl may be absent.
set -e
node -e "fetch('http://127.0.0.1:'+(process.env.CLOUDBRIDGE_HEALTH_PORT||'8080')+'/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"