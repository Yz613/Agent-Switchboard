# Switchboard Firestore Security Specification

## 1. Data Invariants
1. **Owner-Only Isolation & PII Protection**: `/users/{userId}` holds user email and profile data; only the verified owner (`request.auth.uid == userId && request.auth.token.email_verified == true`) may read or write it.
2. **Master Gate Parent Existence**: Every document in `/users/{userId}/agents/{agentId}`, `/users/{userId}/tasks/{taskId}`, and `/users/{userId}/routingLogs/{logId}` requires the parent `/users/{userId}` document to exist.
3. **Referential Integrity**: A task cannot be created or reassigned to a non-existent agent ID; `exists(/databases/$(database)/documents/users/$(userId)/agents/$(incoming().assignedAgentId))` must pass.
4. **Immutable Ownership & Timestamps**: `ownerId` and `createdAt` can never change after creation; `createdAt` and `updatedAt` must equal `request.time`.
5. **Terminal State Locking**: Once a task transitions to `status == 'completed'`, no further updates are permitted.
6. **Bounded Arrays & Strings**: `capabilities` is strictly bounded (`1..12` entries, verified string element), and all strings and document IDs have strict length and regex limits.
7. **Append-Only Routing Logs**: `routingLogs` documents are immutable after creation (`allow update: if false;`).

## 2. The "Dirty Dozen" Payloads (All Must Return PERMISSION_DENIED)
1. **Cross-User Read (PII Leak)**: User B attempts `get` on `/users/userA`.
2. **Unverified Email Write (Email Spoofing)**: User A with `email_verified: false` attempts to create `/users/userA/agents/grokbot`.
3. **Shadow Field Injection on Create**: Creating an agent with an undeclared ghost key `isAdmin: true`.
4. **Identity Spoofing on Create**: User A attempts to create a task under `/users/userA/tasks/t1` with `ownerId: "userB"`.
5. **ID Poisoning**: Creating an agent with document ID containing invalid characters (`"../../admin"` or 200-char string).
6. **Client-Spoofed Timestamp**: Creating a task with a manually supplied `createdAt` timestamp instead of `request.time`.
7. **Orphaned Task Reference**: Creating a task pointing to `assignedAgentId: "non_existent_agent"`.
8. **Array Overflow / Type Poisoning**: Creating an agent with 15 capabilities or a non-string first element (`[123]`).
9. **Terminal State Mutation**: Attempting to update a task whose existing `status` is `'completed'`.
10. **Immutable Field Tampering**: Updating an agent while modifying `ownerId` or `createdAt`.
11. **Value Poisoning on Allowed Update Field**: Updating an agent's `availability` to `"super_available"` or a 10KB string.
12. **Routing Log Tampering**: Attempting to `update` an existing `/users/userA/routingLogs/log1` document.
