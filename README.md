# ♻️ EcoCycle Backend API

**Powering smarter waste collection and recycling operations.**

The EcoCycle Backend is a RESTful API built with Node.js, Express.js, and MongoDB. It powers the EcoCycle waste collection and recycling platform by handling authentication, user management, pickup requests, payments, operational workflows, and dashboard analytics.

It provides a centralized backend for three user roles: **Admin, Operator, and Customer**, with role-based access and protected resources.

---

## 🌱 Overview

EcoCycle Backend is designed to manage the complete waste collection lifecycle.

Customers can submit pickup requests, operators can manage collection activities, and administrators can monitor platform operations through dedicated APIs.

The backend focuses on secure authentication, structured data management, reliable database connectivity, and scalable API architecture.

## ✨ Core Features

### 🔐 Authentication & Authorization
- Better Auth integration.
- JWT-based API authentication.
- Protected API endpoints.
- Role-based access control.
- Session and token validation.
- Resource ownership enforcement.

### 👤 User Management
- Customer account management.
- Operator management.
- Administrative access control.
- Role-specific API permissions.

### ♻️ Waste Category Management
- Retrieve available waste categories.
- Manage category information.
- Support recyclable and non-recyclable waste classification.

### 📍 Service Area Management
- Manage available collection areas.
- Configure area-based collection fees.
- Retrieve service availability information.

### 🚛 Pickup Request Management
- Create and manage pickup requests.
- Track collection request status.
- Support operator collection workflows.
- Handle cancellation and collection progress.

### 💳 Payment Management
- Stripe Checkout integration.
- Payment status tracking.
- Webhook event processing.
- Support for pay-later workflows.
- Test-mode payment processing.

### 📊 Dashboard Analytics
- Waste collection statistics.
- Category-based waste reports.
- Monthly collection statistics.
- Revenue reporting.
- Area-wise collection analytics.
- Recycling performance metrics.
- Collection request status distribution.

*Analytics should be verified against the actual persisted database records before being treated as production reporting.*

---

## 🛠️ Technology Stack

| Technology | Purpose |
|---|---|
| Node.js | JavaScript runtime |
| Express.js | REST API framework |
| MongoDB | NoSQL database |
| Mongoose | Database modeling and queries |
| Better Auth | Authentication |
| JWT | API authentication |
| Stripe | Payment processing |
| Vercel | Backend deployment |

---
