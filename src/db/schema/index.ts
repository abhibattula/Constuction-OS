/**
 * Drizzle schema barrel — drizzle.config.ts points drizzle-kit at this file,
 * and src/db/index.ts passes it to the drizzle client for typed queries.
 * Every new table module must be re-exported here to be migrated.
 */
export * from "./roles";
export * from "./company";
export * from "./tenant";
export * from "./user";
export * from "./audit";
export * from "./customer";
export * from "./property";
export * from "./property-photo";
export * from "./lead";
export * from "./messaging";
export * from "./measurement";
export * from "./pricebook";
export * from "./estimate";
export * from "./conditions";
export * from "./proposal";
export * from "./contract";
export * from "./bidding";
export * from "./compliance";
export * from "./opportunity";
export * from "./payment";
export * from "./otp";
export * from "./ai";
export * from "./webhook-events";
export * from "./notification";
export * from "./opt-out";
export * from "./import";
export * from "./export";
