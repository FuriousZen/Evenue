# Evenue — Event Aggregation Platform

Evenue is a cloud-native event aggregation platform that ingests events from external sources (web pages / calendars), stores normalized event metadata in MongoDB with deterministic deduplication, and exposes a REST API consumed by a React dashboard for browsing, searching, and filtering events.

This repo is organized as a small microservice system:

- **Scraper**: pulls events from a source and POSTs them to the API
- **API**: validates/upserts events and serves query endpoints
- **MongoDB**: persistent metadata store + dedupe + indexes
- **Web**: React dashboard that fetches events from the API

---

## Architecture (How it works)

### Data flow (end-to-end)
1. **Scraper** fetches a source page (ex: UVA Alumni Calendar), parses event fields (title/time/location/url), and sends each event to the API.
2. **API** computes a deterministic `dedupeKey` (hash) from stable fields (e.g., title + startTime + sourceUrl), then performs an **idempotent upsert** into MongoDB:
   - If the event already exists (same `dedupeKey`), it updates.
   - If it’s new, it inserts.
3. **Web dashboard** calls `GET /events` to display events and supports filtering/search (depending on enabled API params).
4. In Kubernetes, the scraper runs as a **CronJob**, keeping the database updated automatically on a schedule.

### Service connectivity
- In **Docker Compose**:
  - scraper → `http://api:3000`
  - api → `mongodb://mongo:27017`
  - web → calls API via `VITE_API_BASE`
- In **Kubernetes**:
  - scraper CronJob → `http://api:3000` (Service DNS)
  - api → `mongo` Service
  - api can run multiple replicas and is **load-balanced** by the Kubernetes Service.


---

## Tech stack

- **Backend**: Node.js (Express), MongoDB
- **Frontend**: React (Vite)
- **Containers**: Docker, Docker Compose
- **Orchestration**: Kubernetes (kind for local), CronJobs, Services, Deployments, StatefulSet
- **Scraping**: Axios + Cheerio (HTML parsing)

---

# Running with Docker Compose (recommended for quick local dev)

## Prereqs
- Docker Desktop installed and running
- kind

## Start the stack
From the repo root: docker compose up -d --build
docker ps
curl http://localhost:3000/health
docker compose run --rm scraper
docker compose logs -f api

## Run with Kubernetes (kind)
kind create cluster --name evenue
kubectl config use-context kind-evenue
kubectl get nodes

From repo root:
docker build -t evenue-api:dev ./apps/api
docker build -t evenue-web:dev ./apps/web
docker build -t evenue-scraper:dev ./apps/scraper
kubectl apply -f infra/k8s/evenue.yaml
kubectl -n evenue get pods -w
kubectl -n evenue port-forward svc/api 4000:3000
kubectl -n evenue port-forward svc/web 5173:5173

Run scraper manually:
kubectl -n evenue create job --from=cronjob/scraper scraper-now
kubectl -n evenue logs -l job-name=scraper-now -f

kubectl -n evenue logs -l app=api -f

## Website when running
http://localhost:5173