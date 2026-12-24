export interface paths {
    "/api/users/{user_id}/facts/{fact_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Update Fact */
        put: operations["updateFact"];
        post?: never;
        /** Delete Fact */
        delete: operations["deleteFact"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/project/identity": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Project Identity */
        get: operations["getProjectIdentity"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/facts/query": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Query Facts */
        post: operations["queryFacts"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/events/query": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Query Events */
        post: operations["queryEvents"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/profiles/query": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Query Profiles */
        post: operations["queryProfiles"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/profiles/batch": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Batch Query Profiles */
        post: operations["queryProfilesBatch"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get User */
        get: operations["getUser"];
        put?: never;
        post?: never;
        /** Forget User */
        delete: operations["forgetUser"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/blobs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Stage an import Blob */
        post: operations["importBlob"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/operations/by-key": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Operation By Key */
        get: operations["getOperationByKeyQuery"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/operations/by-key/{idempotency_key}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Operation By Key */
        get: operations["getOperationByKey"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/operations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List Operations */
        get: operations["listOperations"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/operations/{operation_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Operation */
        get: operations["getOperation"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/sources": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List Sources */
        get: operations["listSources"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/operations/{operation_id}/retry": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Retry Operation */
        post: operations["retryOperation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/maintenance": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Maintenance */
        get: operations["getMaintenance"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/flush": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Flush User */
        post: operations["flushUser"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/blobs/{blob_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Blob */
        get: operations["getBlob"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/sources/{source_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Source */
        get: operations["getSource"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/sources/{source_id}/messages": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Delete Messages */
        delete: operations["deleteMessages"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/profiles": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Profiles */
        get: operations["getProfiles"];
        put?: never;
        /** Add Profile */
        post: operations["addProfile"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/search": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Search */
        post: operations["search"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/history": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** History */
        get: operations["getHistory"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/projects": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List Projects */
        get: operations["listProjects"];
        put?: never;
        /** Create Project */
        post: operations["createProject"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/projects/{project_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /** Update Project */
        patch: operations["updateProject"];
        trace?: never;
    };
    "/api/projects/{project_id}/keys": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List Keys */
        get: operations["listKeys"];
        put?: never;
        /** Create Key */
        post: operations["createKey"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/projects/{project_id}/keys/{key_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Revoke Key */
        delete: operations["revokeKey"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/projects/{project_id}/legacy-token/rotate": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Rotate Legacy Token */
        post: operations["rotateLegacyToken"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/healthcheck": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Healthcheck */
        get: operations["healthcheck"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List Users */
        get: operations["listUsers"];
        put?: never;
        /** Create User */
        post: operations["createUser"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/profiles/{profile_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Profile */
        get: operations["getProfile"];
        put?: never;
        post?: never;
        /** Delete Profile */
        delete: operations["deleteProfile"];
        options?: never;
        head?: never;
        /** Update Profile */
        patch: operations["updateProfile"];
        trace?: never;
    };
    "/api/users/{user_id}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Events */
        get: operations["getEvents"];
        put?: never;
        /** Add Event */
        post: operations["addEvent"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/events/{event_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Event */
        get: operations["getEvent"];
        put?: never;
        post?: never;
        /** Delete Event */
        delete: operations["deleteEvent"];
        options?: never;
        head?: never;
        /** Update Event */
        patch: operations["updateEvent"];
        trace?: never;
    };
    "/api/users/{user_id}/context": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Context */
        post: operations["getContext"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/project/config": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Config */
        get: operations["getConfig"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /** Update Config */
        patch: operations["updateConfig"];
        trace?: never;
    };
    "/api/project/usage": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Usage */
        get: operations["getUsage"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/blobs/flush": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Flush a fixed range of a session Blob
         * @description Freeze the supplied append receipts and enqueue Fact extraction for one Blob.
         */
        post: operations["flushBlobQuery"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/blobs/{blob_id}/flush": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Flush a fixed range of a session Blob
         * @description Freeze the supplied append receipts and enqueue Fact extraction for one Blob.
         */
        post: operations["flushBlob"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/project/usage/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List model use recorded on a UTC date in the authenticated project */
        get: operations["listUsageEvents"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/blobs/detail/by-id": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Blob */
        get: operations["getBlobQuery"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/sources/detail/by-id": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Source */
        get: operations["getSourceQuery"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/users/{user_id}/sources/messages/by-id": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Delete Messages */
        delete: operations["deleteMessagesQuery"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        /** Blob */
        Blob: {
            /** Blob Id */
            blob_id: string;
            /** Source Id */
            source_id: string;
            /**
             * Status
             * @enum {string}
             */
            status: "processing" | "failed" | "active" | "retracted" | "rebuilding";
            /** Message Ids */
            message_ids: string[];
            /** Event Ids */
            event_ids: string[];
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /**
             * Kind
             * @default import
             * @enum {string}
             */
            kind?: "import" | "retract" | "correct";
            flush?: components["schemas"]["FlushProgress"] | null;
        };
        /** Context */
        Context: {
            /** Context */
            context: string;
            /** Entries */
            entries: string[];
        };
        /** ContextInput */
        ContextInput: {
            /** Query */
            query?: string | null;
            /**
             * Max Token Size
             * @default 8192
             */
            max_token_size?: number;
        };
        /** DailyUsage */
        DailyUsage: {
            /**
             * Date
             * @description The date
             */
            date: string;
            /**
             * Total Insert
             * @description The total insert
             */
            total_insert: number;
            /**
             * Total Success Insert
             * @description The total update
             */
            total_success_insert: number;
            /**
             * Total Input Token
             * @description The total input token
             */
            total_input_token: number;
            /**
             * Total Output Token
             * @description The total output token
             */
            total_output_token: number;
            /**
             * Usage Complete
             * @description False when recorded calls lacked token usage. Totals are approximate recorded usage, not a billing ledger; outages or expired counters can lose statistics.
             */
            usage_complete: boolean;
        };
        /** DeleteFact */
        DeleteFact: {
            /** Idempotency Key */
            idempotency_key: string;
            /** Expected Revision */
            expected_revision: number;
            /** Reason */
            reason: string;
        };
        /** DeleteMessages */
        DeleteMessages: {
            /** @description Defaults to true. Set false to withdraw evidence without model calls or follow-up generation for this deletion. Replaying a completed request returns its original receipt regardless of this flag. */
            allow_model_calls?: boolean;
            /** Idempotency Key */
            idempotency_key: string;
            /** Message Ids */
            message_ids: string[];
        };
        /** EventData */
        EventData: {
            /** Title */
            title?: string | null;
            /** Summary */
            summary?: string | null;
            /** Keywords */
            keywords?: string | null;
            /**
             * Event Time
             * @description Story occurrence time in prose; not a storage timestamp
             */
            event_time?: string | null;
            /** Location */
            location?: string | null;
            /** Content */
            content?: string | null;
            /** Interpretation */
            interpretation?: string | null;
            /** Source Id */
            source_id?: string | null;
            /** Blob Id */
            blob_id?: string | null;
            /** Evidence */
            evidence?: components["schemas"]["Evidence"][];
            /**
             * Profile Delta
             * @description List of profile data
             */
            profile_delta?: components["schemas"]["ProfileDelta"][] | null;
            /**
             * Event Tip
             * @description Event tip
             */
            event_tip?: string | null;
            /**
             * Event Tags
             * @description List of event tags
             */
            event_tags?: components["schemas"]["EventTag"][] | null;
        };
        /** EventInput */
        EventInput: {
            content: string;
            title?: string | null;
            summary?: string | null;
            keywords?: string | null;
            event_time?: string | null;
            location?: string | null;
            interpretation?: string | null;
        };
        /** EventPatch */
        EventPatch: {
            content?: string;
            title?: string | null;
            summary?: string | null;
            keywords?: string | null;
            event_time?: string | null;
            location?: string | null;
            interpretation?: string | null;
        };
        /** EventQuery */
        EventQuery: {
            /** Query */
            query?: string | null;
            /** Ids */
            ids?: string[];
            /** Exclude Ids */
            exclude_ids?: string[];
            /**
             * Limit
             * @default 10
             */
            limit?: number;
            /**
             * Max Token Size
             * @default 8192
             */
            max_token_size?: number;
            /** Fact Ids */
            fact_ids?: string[];
            /** Created After */
            created_after?: string | null;
            /** Created Before */
            created_before?: string | null;
            /** Event After */
            event_after?: string | null;
            /** Event Before */
            event_before?: string | null;
        };
        /** EventRecord */
        EventRecord: {
            /**
             * Id
             * Format: uuid
             */
            id: string;
            event_data: components["schemas"]["EventData"];
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
        };
        /** EventTag */
        EventTag: {
            /**
             * Tag
             * @description The event tag
             */
            tag: string;
            /**
             * Value
             * @description The event tag value
             */
            value: string;
        };
        /** Events */
        Events: {
            /** Events */
            events: components["schemas"]["EventRecord"][];
        };
        /** Evidence */
        Evidence: {
            /**
             * Fact Id
             * Format: uuid
             */
            fact_id: string;
            /** Blob Id */
            blob_id: string;
            /** Content */
            content: string;
            /** Topic */
            topic?: string | null;
            /** Sub Topic */
            sub_topic?: string | null;
            /** Subject */
            subject?: string | null;
            /** Reporter */
            reporter?: string | null;
            /**
             * Certainty
             * @enum {string}
             */
            certainty: "asserted" | "reported" | "uncertain" | "legacy";
            /** Revision */
            revision: number;
            /** Created At */
            created_at?: string | null;
            /** Updated At */
            updated_at?: string | null;
            /** Support Groups */
            support_groups: string[][];
            fact_time?: components["schemas"]["FactTime"] | null;
            /** Source Messages */
            source_messages?: components["schemas"]["SourceObservation"][];
        };
        /** FactQuery */
        FactQuery: {
            /** Query */
            query?: string | null;
            /** Ids */
            ids?: string[];
            /** Exclude Ids */
            exclude_ids?: string[];
            /**
             * Limit
             * @default 10
             */
            limit?: number;
            /**
             * Max Token Size
             * @default 8192
             */
            max_token_size?: number;
            /** Source Ids */
            source_ids?: string[];
            /** Recorded After */
            recorded_after?: string | null;
            /** Recorded Before */
            recorded_before?: string | null;
            /** Event After */
            event_after?: string | null;
            /** Event Before */
            event_before?: string | null;
        };
        /** FactTime */
        FactTime: {
            /** Start */
            start: string | null;
            /** End */
            end: string | null;
            /**
             * Precision
             * @enum {string}
             */
            precision: "year" | "month" | "day" | "range" | "unknown";
            /** Evidence */
            evidence: components["schemas"]["TimeEvidence"][];
        };
        /** FlushInput */
        FlushInput: {
            /** Idempotency Key */
            idempotency_key: string;
            /** @description Optional attribution tag recorded on usage events emitted by this maintenance flush. Excluded from idempotency digest. */
            usage_tag?: string | null;
        };
        /** FlushProgress */
        FlushProgress: {
            /**
             * Operation Id
             * Format: uuid
             */
            operation_id: string;
            /**
             * Status
             * @enum {string}
             */
            status: "pending" | "running" | "completed" | "failed";
            /** Blob Ids */
            blob_ids: string[];
            /** Attempts */
            attempts: number;
            /** Available At */
            available_at: string | null;
            error: components["schemas"]["OperationError"] | null;
            /** Retryable */
            retryable: boolean;
        };
        /** FlushResult */
        FlushResult: {
            /** Blob Ids */
            blob_ids: string[];
            /** Profile Ids */
            profile_ids: string[];
            /** Event Ids */
            event_ids: string[];
            /** Memory Version */
            memory_version?: number | null;
        };
        /** ForgottenUser */
        ForgottenUser: {
            /**
             * User Id
             * Format: uuid
             */
            user_id: string;
            /**
             * Forgotten
             * @constant
             */
            forgotten: true;
        };
        RequestValidationError: {
            detail: {
                code: string;
                message: string;
                retryable: boolean;
            };
        };
        /** HTTPValidationError */
        HTTPValidationError: {
            /** Detail */
            detail?: components["schemas"]["ValidationError"][];
        };
        /** Health */
        Health: {
            /**
             * Status
             * @default ok
             */
            status?: string;
        };
        /** HistoricalProfile */
        HistoricalProfile: {
            /**
             * Id
             * Format: uuid
             */
            id: string;
            /** Content */
            content: string;
            /** Topic */
            topic: string;
            /** Sub Topic */
            sub_topic: string;
            /** Source Ids */
            source_ids: string[];
            /** Fact Ids */
            fact_ids: string[];
        };
        /** History */
        History: {
            /** Entries */
            entries: components["schemas"]["HistoryEntry"][];
        };
        /** HistoryEntry */
        HistoryEntry: {
            /**
             * Revision Id
             * Format: uuid
             */
            revision_id: string;
            /** Operation Id */
            operation_id: string | null;
            /** Source Id */
            source_id: string | null;
            /** Maintenance Version */
            maintenance_version?: number | null;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /** Profiles */
            profiles: components["schemas"]["HistoricalProfile"][];
            /** Added */
            added: components["schemas"]["HistoricalProfile"][];
            /** Removed */
            removed: components["schemas"]["HistoricalProfile"][];
        };
        /** IdData */
        IdData: {
            /**
             * Id
             * @description The UUID identifier
             */
            id: string;
        };
        /** ImageAttachment */
        ImageAttachment: {
            /**
             * Url
             * @description Temporary extraction input; never returned as durable message evidence.
             */
            url: string;
            /**
             * Mimetype
             * @enum {string}
             */
            mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
            /** Width */
            width: number;
            /** Height */
            height: number;
            /** Bytesize */
            byteSize: number;
        };
        /** ImportSource */
        ImportSource: {
            /** Idempotency Key */
            idempotency_key: string;
            /** Source Id */
            source_id: string;
            /** Messages */
            messages: components["schemas"]["SourceMessage"][];
            /** Metadata */
            metadata?: {
                [key: string]: unknown;
            };
            /**
             * @description Optional maintenance-only effort. The first accepted import fixes its value. When no selected Blob supplies an override, the project setting applies.
             * @enum {string}
             */
            maintenance_reasoning_effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
        };
        /** IssuedKey */
        IssuedKey: {
            /**
             * Key Id
             * Format: uuid
             */
            key_id: string;
            /** Name */
            name: string;
            /** Scopes */
            scopes: ("read" | "write" | "admin")[];
            /** Expires At */
            expires_at: string | null;
            /** Revoked At */
            revoked_at: string | null;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /** Token */
            token: string;
        };
        /** KeyCreate */
        KeyCreate: {
            /** Name */
            name: string;
            /** Scopes */
            scopes: ("read" | "write" | "admin")[];
            /** Expires At */
            expires_at?: string | null;
        };
        /** Keys */
        Keys: {
            /** Keys */
            keys: components["schemas"]["ManagedKey"][];
        };
        /** LegacyToken */
        LegacyToken: {
            /** Token */
            token: string;
        };
        /** MaintenanceStatus */
        MaintenanceStatus: {
            /** Pending Blob Count */
            pending_blob_count: number;
            /** Flushes */
            flushes: components["schemas"]["FlushProgress"][];
        };
        /** ManagedKey */
        ManagedKey: {
            /**
             * Key Id
             * Format: uuid
             */
            key_id: string;
            /** Name */
            name: string;
            /** Scopes */
            scopes: ("read" | "write" | "admin")[];
            /** Expires At */
            expires_at: string | null;
            /** Revoked At */
            revoked_at: string | null;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
        };
        /** ManagedProject */
        ManagedProject: {
            /** Project Id */
            project_id: string;
            /** Status */
            status: string;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
        };
        /** Operation */
        Operation: {
            /**
             * Operation Id
             * Format: uuid
             */
            operation_id: string;
            /**
             * Kind
             * @default import
             * @enum {string}
             */
            kind?: "import" | "retract" | "correct" | "legacy_import" | "flush" | "fact_flush" | "append";
            /**
             * Status
             * @enum {string}
             */
            status: "processing" | "completed" | "failed" | "staged";
            /** Source Id */
            source_id: string | null;
            /** Blob Id */
            blob_id: string | null;
            /** Result */
            result: components["schemas"]["SourceResult"] | components["schemas"]["FlushResult"] | null;
            error: components["schemas"]["OperationError"] | null;
            flush?: components["schemas"]["FlushProgress"] | null;
        };
        /** OperationError */
        OperationError: {
            /** Code */
            code: string;
            /** Retryable */
            retryable: boolean;
        };
        /** Operations */
        Operations: {
            /** Operations */
            operations: components["schemas"]["Operation"][];
        };
        /** Profile */
        Profile: {
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /**
             * Id
             * Format: uuid
             */
            id: string;
            /** Content */
            content: string;
            /** Topic */
            topic: string;
            /** Sub Topic */
            sub_topic: string;
            /** Source Ids */
            source_ids: string[];
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
        };
        /** ProfileConfig */
        ProfileConfig: {
            /** Profile Config */
            profile_config: string;
        };
        /** ProfileDelta */
        ProfileDelta: {
            /**
             * Content
             * @description The profile content
             */
            content: string;
            /**
             * Attributes
             * @description User profile attributes in JSON, containing 'topic', 'sub_topic'
             */
            attributes: {
                [key: string]: unknown;
            } | null;
        };
        /** ProfileInput */
        ProfileInput: {
            /** Content */
            content: string;
            /** Topic */
            topic: string;
            /** Sub Topic */
            sub_topic: string;
        };
        /** ProfileQuery */
        ProfileQuery: {
            /** Query */
            query?: string | null;
            /** Ids */
            ids?: string[];
            /** Exclude Ids */
            exclude_ids?: string[];
            /**
             * Limit
             * @default 10
             */
            limit?: number;
            /**
             * Max Token Size
             * @default 8192
             */
            max_token_size?: number;
            /** Topic */
            topic?: string | null;
            /** Sub Topic */
            sub_topic?: string | null;
        };
        /** ProfileBatchItem */
        ProfileBatchItem: {
            /**
             * Id
             * Format: uuid
             */
            id: string;
            /** Topic */
            topic: string;
            /** Sub Topic */
            sub_topic: string;
            /** Content */
            content: string;
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
            /**
             * Truncated
             * @constant
             */
            truncated?: true;
        };
        /** ProfileBatchQueryGroup */
        ProfileBatchQueryGroup: {
            /** Key */
            key: string;
            /** Topics */
            topics?: string[] | null;
            /** Sub Topics */
            sub_topics?: string[] | null;
            /** Exclude Ids */
            exclude_ids?: string[];
            /**
             * Limit
             * @default 10
             */
            limit?: number;
            /**
             * Max Token Size
             * @description Per-group token budget. Defaults to floor(8192 / queries.length). Effective total budget across all groups cannot exceed 10000.
             */
            max_token_size?: number;
        };
        /** ProfileBatchQuery */
        ProfileBatchQuery: {
            /** Queries */
            queries: components["schemas"]["ProfileBatchQueryGroup"][];
        };
        /** ProfileBatchResultGroup */
        ProfileBatchResultGroup: {
            /** Key */
            key: string;
            /** Profiles */
            profiles: components["schemas"]["ProfileBatchItem"][];
        };
        /** ProfileBatchResponse */
        ProfileBatchResponse: {
            /** Results */
            results: components["schemas"]["ProfileBatchResultGroup"][];
        };
        /** Profiles */
        Profiles: {
            /** Profiles */
            profiles: components["schemas"]["Profile"][];
        };
        /** ProjectCreate */
        ProjectCreate: {
            /** Project Id */
            project_id: string;
        };
        /** ProjectIdentity */
        ProjectIdentity: {
            /** Project Id */
            project_id: string;
        };
        /** ProjectUpdate */
        ProjectUpdate: {
            /**
             * Status
             * @enum {string}
             */
            status: "active" | "suspended";
        };
        /** ProjectUser */
        ProjectUser: {
            /**
             * Id
             * Format: uuid
             */
            id: string;
            /** Project Id */
            project_id: string;
            /** Additional Fields */
            additional_fields: {
                [key: string]: unknown;
            } | null;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
            /** Profile Count */
            profile_count: number;
            /** Event Count */
            event_count: number;
        };
        /** Projects */
        Projects: {
            /** Projects */
            projects: components["schemas"]["ManagedProject"][];
        };
        /** QueriedEvent */
        QueriedEvent: {
            /**
             * Id
             * Format: uuid
             */
            id: string;
            event_data: components["schemas"]["QueriedEventData"];
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
            /** Score */
            score: number;
        };
        /** QueriedEventData */
        QueriedEventData: {
            /** Title */
            title?: string | null;
            /** Summary */
            summary?: string | null;
            /** Keywords */
            keywords?: string | null;
            /**
             * Event Time
             * @description Story occurrence time in prose; not a storage timestamp
             */
            event_time?: string | null;
            /** Location */
            location?: string | null;
            /** Content */
            content?: string | null;
            /** Interpretation */
            interpretation?: string | null;
            /** Source Id */
            source_id?: string | null;
            /** Blob Id */
            blob_id?: string | null;
            /** Evidence */
            evidence?: components["schemas"]["Evidence"][];
            /**
             * Profile Delta
             * @description List of profile data
             */
            profile_delta?: components["schemas"]["ProfileDelta"][] | null;
            /**
             * Event Tip
             * @description Event tip
             */
            event_tip?: string | null;
            /**
             * Event Tags
             * @description List of event tags
             */
            event_tags?: components["schemas"]["EventTag"][] | null;
            /** Fact Ids */
            fact_ids: string[];
        };
        /** QueriedEvents */
        QueriedEvents: {
            /** Events */
            events: components["schemas"]["QueriedEvent"][];
        };
        /** QueriedFacts */
        QueriedFacts: {
            /** Facts */
            facts: components["schemas"]["SearchFact"][];
        };
        /** QueriedProfiles */
        QueriedProfiles: {
            /** Profiles */
            profiles: components["schemas"]["SearchProfile"][];
        };
        /** SearchEvent */
        SearchEvent: {
            /**
             * Id
             * Format: uuid
             */
            id: string;
            /** Content */
            content: string;
            /** Source Id */
            source_id: string | null;
            /** Blob Id */
            blob_id: string | null;
            /** Score */
            score: number;
            /**
             * Occurred At
             * Format: date-time
             */
            occurred_at: string;
            /** Evidence */
            evidence?: components["schemas"]["Evidence"][];
            /** Title */
            title?: string | null;
            /** Summary */
            summary?: string | null;
            /** Interpretation */
            interpretation?: string | null;
            /** Keywords */
            keywords?: string | null;
            /**
             * Event Time
             * @description Story occurrence time in prose; not a storage timestamp
             */
            event_time?: string | null;
            /** Location */
            location?: string | null;
            /** Fact Ids */
            fact_ids?: string[];
        };
        /** SearchFact */
        SearchFact: {
            /**
             * Id
             * Format: uuid
             */
            id: string;
            /** Content */
            content: string;
            /** Source Id */
            source_id: string;
            /** Blob Id */
            blob_id: string;
            /** Score */
            score: number;
            /**
             * Occurred At
             * Format: date-time
             */
            occurred_at: string;
            /** Created At */
            created_at?: string | null;
            /** Updated At */
            updated_at?: string | null;
            evidence: components["schemas"]["Evidence"];
        };
        /** SearchInput */
        SearchInput: {
            /** Query */
            query: string;
            /**
             * Limit
             * @default 10
             */
            limit?: number;
            /**
             * Max Token Size
             * @default 8192
             */
            max_token_size?: number;
            /** Exclude Fact Ids */
            exclude_fact_ids?: string[];
            /** Exclude Event Ids */
            exclude_event_ids?: string[];
            /** Exclude Profile Ids */
            exclude_profile_ids?: string[];
            /** Exclude Profile Topics */
            exclude_profile_topics?: string[];
            /**
             * Include Events
             * @default true
             */
            include_events?: boolean;
            /** Event Max Tokens */
            event_max_tokens?: number | null;
        };
        /** SearchProfile */
        SearchProfile: {
            /**
             * Id
             * Format: uuid
             */
            id: string;
            /** Content */
            content: string;
            /** Topic */
            topic: string;
            /** Sub Topic */
            sub_topic: string;
            /** Fact Ids */
            fact_ids: string[];
            /** Source Ids */
            source_ids: string[];
            /** Score */
            score: number;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
        };
        /** SearchResult */
        SearchResult: {
            /** Events */
            events: components["schemas"]["SearchEvent"][];
            /** Facts */
            facts: components["schemas"]["SearchFact"][];
            /** Profiles */
            profiles: components["schemas"]["SearchProfile"][];
        };
        /** Source */
        Source: {
            /** Source Id */
            source_id: string;
            /** Legacy */
            legacy: boolean;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /** Message Ids */
            message_ids: string[];
            /** Deleted Message Ids */
            deleted_message_ids: string[];
            /** Blobs */
            blobs: components["schemas"]["Blob"][];
            /** Evidence */
            evidence: components["schemas"]["Evidence"][];
            /** Next Message Offset */
            next_message_offset: number | null;
            /** Next Blob Offset */
            next_blob_offset: number | null;
            /** Next Evidence Offset */
            next_evidence_offset: number | null;
        };
        /** SourceMessage */
        SourceMessage: {
            /** Message Id */
            message_id: string;
            /**
             * Role
             * @enum {string}
             */
            role: "user" | "assistant" | "system" | "tool";
            /** Content */
            content: string;
            /**
             * Occurred At
             * Format: date-time
             */
            occurred_at: string;
            /** Time Zone */
            time_zone?: string | null;
            visual_description?: string;
        };
        /** SourceObservation */
        SourceObservation: {
            /** Message Id */
            message_id: string;
            /**
             * Recorded At
             * Format: date-time
             */
            recorded_at: string;
            /** Time Zone */
            time_zone?: string | null;
        };
        /** SourceResult */
        SourceResult: {
            /** Event Ids */
            event_ids: string[];
            /** Profile Ids */
            profile_ids: string[];
            /** Memory Version */
            memory_version?: number | null;
            /** Fact Ids */
            fact_ids?: string[];
        };
        /** SourceSummary */
        SourceSummary: {
            /** Source Id */
            source_id: string;
            /** Legacy */
            legacy: boolean;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
        };
        /** Sources */
        Sources: {
            /** Sources */
            sources: components["schemas"]["SourceSummary"][];
        };
        /** TimeEvidence */
        TimeEvidence: {
            /** Message Id */
            message_id: string;
            /** Expression */
            expression: string;
        };
        /** UpdateFact */
        UpdateFact: {
            /** Idempotency Key */
            idempotency_key: string;
            /** Expected Revision */
            expected_revision: number;
            /** Reason */
            reason: string;
            /** Content */
            content: string;
            /** Subject */
            subject: string;
            /** Reporter */
            reporter: string;
            /**
             * Certainty
             * @enum {string}
             */
            certainty: "asserted" | "reported" | "uncertain";
            /** Support Groups */
            support_groups: string[][];
            fact_time: components["schemas"]["FactTime"] | null;
        };
        /** Usage */
        Usage: {
            /** Usages */
            usages: components["schemas"]["DailyUsage"][];
        };
        /** UserData */
        UserData: {
            /**
             * Data
             * @description User additional data in JSON
             */
            data?: {
                [key: string]: unknown;
            } | null;
            /**
             * Id
             * @description User ID in UUIDv4/5
             */
            id?: string | null;
            /**
             * Created At
             * @description Timestamp when the user was created
             */
            created_at?: string | null;
            /**
             * Updated At
             * @description Timestamp when the user was last updated
             */
            updated_at?: string | null;
        };
        /** Users */
        Users: {
            /** Users */
            users: components["schemas"]["ProjectUser"][];
            /** Count */
            count: number;
        };
        /** ValidationError */
        ValidationError: {
            /** Location */
            loc: (string | number)[];
            /** Message */
            msg: string;
            /** Error Type */
            type: string;
        };
        ExpiredAppendInputsError: {
            detail: {
                /** @constant */
                code: "expired_append_inputs";
                message: string;
                /** @constant */
                retryable: false;
                append_operation_ids: string[];
            };
        };
        FactFlushInput: {
            idempotency_key: string;
            append_operation_ids: string[];
            /** @description Optional attribution tag recorded on usage events emitted by this Fact flush and its triggered maintenance. Excluded from idempotency digest. */
            usage_tag?: string | null;
        };
        UsageEvent: {
            /** Format: uuid */
            id: string;
            /**
             * Format: uuid
             * @description Null for anonymized usage.
             */
            user_id: string | null;
            /** Format: date-time */
            occurred_at: string;
            /** @enum {string} */
            kind: "fact_extraction" | "agent_loop" | "embedding";
            /** @enum {string} */
            provider: "openai" | "jina" | "ollama";
            model: string | null;
            service_tier: string | null;
            input_tokens: number | null;
            output_tokens: number | null;
            cached_tokens?: number | null;
            cache_write_tokens?: number | null;
            cache_write_30m_tokens?: number | null;
            cache_write_12h_tokens?: number | null;
            /** @description False when the provider returned inconsistent or invalid token details. */
            usage_valid?: boolean;
            /** @description Optional attribution tag copied from the triggering flush operation. */
            usage_tag?: string | null;
        };
        UsageEvents: {
            project_id: string;
            events: components["schemas"]["UsageEvent"][];
            next_cursor: string | null;
            /**
             * Format: date
             * @description Earliest retained UTC record date for this project or user, present on the first page.
             */
            first_recorded_date?: string | null;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    updateFact: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                fact_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["UpdateFact"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Still processing; query the original operation. */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    deleteFact: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                fact_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeleteFact"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Still processing; query the original operation. */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getProjectIdentity: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProjectIdentity"];
                };
            };
        };
    };
    queryFacts: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["FactQuery"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["QueriedFacts"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    queryEvents: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["EventQuery"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["QueriedEvents"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    queryProfiles: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProfileQuery"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["QueriedProfiles"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    queryProfilesBatch: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProfileBatchQuery"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProfileBatchResponse"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RequestValidationError"];
                };
            };
        };
    };
    getUser: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UserData"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    forgetUser: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ForgottenUser"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    importBlob: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ImportSource"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Successful Response */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getOperationByKeyQuery: {
        parameters: {
            query: {
                /** @description The exact key from the original operation. */
                idempotency_key: string;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RequestValidationError"];
                };
            };
        };
    };
    getOperationByKey: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                idempotency_key: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    listOperations: {
        parameters: {
            query?: {
                limit?: number;
                offset?: number;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operations"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getOperation: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                operation_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    listSources: {
        parameters: {
            query?: {
                limit?: number;
                offset?: number;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Sources"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    retryOperation: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                operation_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getMaintenance: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MaintenanceStatus"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    flushUser: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["FlushInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getBlob: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                blob_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Blob"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getSource: {
        parameters: {
            query?: {
                limit?: number;
                message_offset?: number;
                blob_offset?: number;
                evidence_offset?: number;
            };
            header?: never;
            path: {
                user_id: string;
                source_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Source"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    deleteMessages: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                source_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeleteMessages"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getProfiles: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Profiles"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    addProfile: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProfileInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["IdData"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    search: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SearchInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SearchResult"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getHistory: {
        parameters: {
            query?: {
                limit?: number;
                offset?: number;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["History"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    listProjects: {
        parameters: {
            query?: {
                limit?: number;
                offset?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Projects"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    createProject: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProjectCreate"];
            };
        };
        responses: {
            /** @description Successful Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ManagedProject"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    updateProject: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                project_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProjectUpdate"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ManagedProject"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    listKeys: {
        parameters: {
            query?: {
                limit?: number;
                offset?: number;
            };
            header?: never;
            path: {
                project_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Keys"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    createKey: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                project_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["KeyCreate"];
            };
        };
        responses: {
            /** @description Successful Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["IssuedKey"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    revokeKey: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                project_id: string;
                key_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    rotateLegacyToken: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                project_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LegacyToken"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    healthcheck: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Health"];
                };
            };
            /** @description Service temporarily unavailable */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        detail: {
                            code: string;
                            message: string;
                            retryable: boolean;
                        };
                    };
                };
            };
        };
    };
    listUsers: {
        parameters: {
            query?: {
                search?: string;
                order_by?: "updated_at" | "profile_count" | "event_count";
                order_desc?: boolean;
                limit?: number;
                offset?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Users"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    createUser: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["UserData"];
            };
        };
        responses: {
            /** @description Successful Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["IdData"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getProfile: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                profile_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Profile"];
                };
            };
            /** @description Profile not found in this user and project */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    deleteProfile: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                profile_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    updateProfile: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                profile_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProfileInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getEvents: {
        parameters: {
            query?: {
                limit?: number;
                time_range_in_days?: number;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Events"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    addEvent: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["EventInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["IdData"];
                };
            };
            /** @description The request or Event text exceeds the configured input budget. */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getEvent: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                event_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EventRecord"];
                };
            };
            /** @description Event not found in this user and project */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    deleteEvent: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                event_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    updateEvent: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                event_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["EventPatch"];
            };
        };
        responses: {
            /** @description Successful Response */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The Event changed before the edit was saved. Read the Event before retrying. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The request or Event text exceeds the configured input budget. */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getContext: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ContextInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Context"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getConfig: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProfileConfig"];
                };
            };
        };
    };
    updateConfig: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProfileConfig"];
            };
        };
        responses: {
            /** @description Successful Response */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getUsage: {
        parameters: {
            query?: {
                last_days?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Usage"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    flushBlobQuery: {
        parameters: {
            query: {
                /** @description The exact Blob ID from the append receipt. */
                blob_id: string;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["FactFlushInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Successful Response */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description The range was rejected. If an append expired, its Operation ID is identified. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExpiredAppendInputsError"] | {
                        detail: {
                            code: string;
                            message: string;
                            retryable: boolean;
                        };
                    };
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RequestValidationError"];
                };
            };
        };
    };
    flushBlob: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
                blob_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["FactFlushInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Successful Response */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description The range was rejected. If an append expired, its Operation ID is identified. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExpiredAppendInputsError"] | {
                        detail: {
                            code: string;
                            message: string;
                            retryable: boolean;
                        };
                    };
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    listUsageEvents: {
        parameters: {
            query: {
                date: string;
                user_id?: string;
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Model usage page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UsageEvents"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HTTPValidationError"];
                };
            };
        };
    };
    getBlobQuery: {
        parameters: {
            query: {
                blob_id: string;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Blob"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RequestValidationError"];
                };
            };
        };
    };
    getSourceQuery: {
        parameters: {
            query: {
                source_id: string;
                limit?: number;
                message_offset?: number;
                blob_offset?: number;
                evidence_offset?: number;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Source"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RequestValidationError"];
                };
            };
        };
    };
    deleteMessagesQuery: {
        parameters: {
            query: {
                source_id: string;
            };
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeleteMessages"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Operation"];
                };
            };
            /** @description Validation Error */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RequestValidationError"];
                };
            };
        };
    };
}
