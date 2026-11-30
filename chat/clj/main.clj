;; Synthigy Chat — babashka BFF (real-time, Tyrell UI).
;;
;; • RLS    — one confidential `chat-bff` client + `acting_as` per user. Which
;;            rooms and messages a user sees, and what they may change, is
;;            decided by the guards in the model, never by this file.
;; • LIVE   — per tab, three watch-queries (rooms, the rooms' messages, the
;;            activity SQL), each re-fetched AS that user on every change and
;;            pushed as a Datastar SSE patch. Membership changes are live too.
;; • ERRORS — every write that the engine refuses comes back with a typed code
;;            and category; the toast shows them as they arrived.
;; • SQL    — the activity panel is one SQL template for everyone; the engine
;;            injects the guards, so each user counts only what they can read.
;; • NOTIFY — each tab's message watch is scoped to the RECORDS of the rooms
;;            its user may read, not to the whole entity: a message elsewhere
;;            raises no event for it. Events carry no data; the tab re-reads as
;;            its user, and toasts, unread badges and the tab title come from
;;            that re-read, so a notification never shows a row RLS hides.
;; • /history powers the edit trail and the recovery of deleted messages.
;; • UI     — Tyrell web components (<ty-*>) + Datastar, both via CDN. No build.
;;
;; Run:  bb main.clj   → http://localhost:5177 (PORT overrides)
;; Open two tabs as different users (?user=alice / ?user=bob) and watch a
;; message, a new member or a removal reach both, live.

(require '[org.httpkit.server :as http]
         '[hiccup2.core :as h]
         '[hiccup.util :as hu]
         '[clojure.string :as str]
         '[clojure.java.io :as io]
         '[babashka.json :as json]
         '[tyrell.lucide :as L]                ; icon SVGs from the dev.gersak/tyrell-icons jar
         '[synthigy.client :as syn]
         '[synthigy.client.core :as core]
         ;; generated from ../xsql/chat.xsql — regenerate with `bb gen`
         '[chat.ops.message :as message]
         '[chat.ops.room :as room])

;; Real Tyrell icons: each tyrell.lucide var IS the full <svg> string. Slot it
;; into <ty-icon> — renders server-side, sizes via ty-icon, survives morphs.
(def lucide {"send" L/send "pencil" L/pencil "trash" L/trash-2 "clock" L/clock
             "sun" L/sun "moon" L/moon "chat" L/message-circle "x" L/x
             "crown" L/crown "users" L/users "user-plus" L/user-plus "hash" L/hash
             "plus" L/plus "chart" L/chart-column "shield" L/shield-check
             "lock" L/lock "alert" L/circle-alert "eye" L/eye "sigma" L/sigma
             "bell" L/bell "back" L/arrow-left "compass" L/compass})

(defn icon [nm & {:keys [size cls] :or {size "sm"}}]
  [:ty-icon (cond-> {:size size} cls (assoc :class cls))
   (hu/raw-string (lucide nm))])

;; ── Config ─────────────────────────────────────────────────────────────────

(defn env [k d] (let [v (System/getenv k)] (if (str/blank? v) d v)))

(def endpoint (env "SYNTHIGY_ENDPOINT" "http://localhost:7887"))
;; What the BROWSER is told to call (the tools rail talks to the engine
;; directly). Behind a proxy that fronts both on one hostname (the sandbox)
;; this is the public origin; SYNTHIGY_ENDPOINT stays the address we dial.
(def public-endpoint (env "SYNTHIGY_PUBLIC_ENDPOINT" endpoint))
;; The examples landing page, when one is in front of this demo.
(def examples-url (env "EXAMPLES_URL" nil))

(syn/connect! {:endpoint      endpoint
               :client-id     (env "SYNTHIGY_CLIENT_ID" "chat-bff")
               :client-secret (env "SYNTHIGY_CLIENT_SECRET" nil)})

;; Nothing about the seeded data is pinned here. The cast is whoever setup
;; made an Internal Member, rooms come from the database per user, and the
;; attribute xid the /history filter needs comes from /schema.

(def content-attr
  (get-in (syn/schema ["chat-message"])
          [:entities :chat_message :xids :attributes :content]))

(defn cast-directory
  "Active Internal Members who are in a room or wrote in one — the chat's cast, by name."
  []
  (let [involved (into #{}
                       (concat (for [r (room/rooms {}) p (concat (:members r) (:administrators r))] (:xid p))
                               (for [m (syn/search "Chat Message" nil {:author [{:selections {:xid nil}}]})]
                                 (get-in m [:author :xid]))))]
    (->> (syn/search "User Role" {:name {:_eq "Internal Member"}}
                     {:users [{:selections {:xid nil :name nil :type nil :active nil}}]})
         (mapcat :users)
         (filter #(and (:active %) (= "PERSON" (name (:type %))) (involved (:xid %))))
         (map (juxt :name #(select-keys % [:xid :name])))
         (into (sorted-map)))))

(def people (atom (cast-directory)))

(defn user-xid [user-key] (:xid (@people user-key)))

(when (empty? @people)
  (println "No chat cast on" endpoint "— run `bb setup` first."))

;; A room record is touched by its own columns; membership lives on relations,
;; so a live room list must also listen to those two.
(def room-relations ["chat_room.members" "chat_room.administrators"])

(defonce deleted-log (atom []))                 ; [{:xid :room :author}], in BFF memory
(defonce conns (atom {}))                       ; SSE channel → its watches
(defonce last-seen (atom {}))                   ; uid → room xid → newest published-on seen

;; ── Data (all RLS-scoped via acting_as) ────────────────────────────────────

(defn rooms-of [user-key]
  (room/rooms {} :acting-as (user-xid user-key)))

(defn messages-of [user-key room-xids]
  (if (seq room-xids)
    (message/list {:rooms (vec room-xids)} :acting-as (user-xid user-key))
    []))

(def message-max 2000)

(defn check-content
  "A message is some text, at most message-max characters. Checked here, so a
  hand-made request is held to the same rule as the composer."
  [content]
  (let [c (str/trim (or content ""))]
    (cond (str/blank? c) (throw (ex-info "A message can't be empty." {}))
          (> (count c) message-max) (throw (ex-info (str "At most " message-max " characters.") {}))
          :else c)))

(defn send-message! [user-key room-xid content]
  (let [content (check-content content)]
    ;; `author` is a user-typed attribute, which the engine expands into a
    ;; to-one relation — write it as one, never as an internal row id.
    (syn/sync "Chat Message"
              {:content content
               :author {:xid (user-xid user-key)}
               :published-on (str (java.time.Instant/now))
               :chat-room {:xid room-xid}}
              :acting-as (user-xid user-key))))

(defn edit-message! [user-key xid content]
  (syn/stack "Chat Message" {:xid xid :content (check-content content)}
             :acting-as (user-xid user-key)))

(defn delete-message! [user-key xid]
  ;; The room and author are read from the message itself, as this user, so
  ;; the recovery panel shows it only to those its read guard lets in.
  (let [m (first (filter #(= xid (:xid %)) (messages-of user-key (map :xid (rooms-of user-key)))))]
    (syn/delete "Chat Message" {:xid xid} :acting-as (user-xid user-key))
    (when m
      (swap! deleted-log conj {:xid xid
                               :room (get-in m [:chat-room :xid])
                               :author (get-in m [:author :xid])}))))

(defn add-member! [user-key room-xid member-xid]
  ;; stack ADDS to the link-set; the room's write guard decides whether this
  ;; user may touch the room's links at all.
  (syn/stack "Chat Room" {:xid room-xid :members [{:xid member-xid}]}
             :acting-as (user-xid user-key)))

(defn remove-member! [user-key room-xid member-xid]
  ;; sync REPLACES the link-set with what is sent. The member list is read as
  ;; this same user, so a user can only ever resend what they can see.
  (let [r (first (filter #(= room-xid (:xid %)) (rooms-of user-key)))]
    (syn/sync "Chat Room"
              {:xid room-xid
               :members (vec (for [m (:members (or r {})) :when (not= member-xid (:xid m))]
                               {:xid (:xid m)}))}
              :acting-as (user-xid user-key))))

(defn open-room! [user-key room-name description]
  ;; The app opens a room AS ITSELF and hands it to the user: from then on
  ;; only the room's administrators may change it. `name` is unique in the
  ;; model — a duplicate comes back as UNIQUE_VIOLATION.
  (let [u (user-xid user-key)]
    (when (str/blank? room-name)
      (throw (ex-info "A room needs a name." {})))
    (when (> (count (str/trim room-name)) 60)
      (throw (ex-info "A room name is at most 60 characters." {})))
    (syn/sync "Chat Room" {:xid (core/new-xid) :name (str/trim room-name)
                           :description (when-not (str/blank? description) description)
                           :administrators [{:xid u}] :members [{:xid u}]})))

(defn content-history [xid]
  (->> (syn/history-events xid)
       (filter #(= content-attr (:attribute-xid %)))
       (map (fn [e] {:ts (:ts e) :value (:value e)}))
       (sort-by :ts)))

(defn recover-deleted [xid]
  (-> (syn/history-get-at xid (str (java.time.Instant/now)) :include-deleted? true)
      (get (keyword content-attr))))

;; ── Fragments (Tyrell components) ──────────────────────────────────────────

(defn url
  "`path` with query params, every value URL-encoded — safe inside a Datastar
   expression's single-quoted string, whatever a user or room name holds."
  [path & kvs]
  (str path "?" (str/join "&" (for [[k v] (partition 2 kvs)]
                                 (str (name k) "=" (java.net.URLEncoder/encode (str v) "UTF-8"))))))

(defn time-str [t] (some-> t str (#(subs % 0 (min 19 (count %)))) (str/replace "T" " ")))

(defn hhmm [t] (some-> (time-str t) (#(when (>= (count %) 16) (subs % 11 16)))))

;; ty-bg-accent does not exist in tyrell TC31, so diana rendered colourless
(def avatar-hue {"alice" 215 "bob" 150 "charlie" 35 "diana" 320})

(defn avatar [name size]
  (let [hue (avatar-hue (str/lower-case (str name)) (mod (hash (str name)) 360))]
    [:div.shrink-0.rounded-full.grid.place-items-center.font-semibold.select-none
     {:class size
      :style (str "background:oklch(0.42 0.11 " hue ");color:oklch(0.93 0.05 " hue ")")}
     (str/upper-case (subs (str name) 0 (min 1 (count (str name)))))]))

(defn display-name [k] (if (str/blank? k) "?" (str (str/upper-case (subs k 0 1)) (subs k 1))))

(defn person-key
  "The cast's handle for a user xid. A user's name is not readable through a
  relation for everyone, so the app names its cast itself."
  [xid fallback]
  (or (some (fn [[k p]] (when (= xid (:xid p)) k)) @people) fallback "?"))

(defn xids [people] (set (map :xid people)))

(defn access
  "Why `uid` can read room `r`: :admin, :member, or :author (only through
   messages they wrote — the room's third read guard)."
  [uid r]
  (cond (contains? (xids (:administrators r)) uid) :admin
        (contains? (xids (:members r)) uid)        :member
        :else                                      :author))

(defn access-chip [a]
  (case a
    :admin  [:span.flex.items-center.gap-1.t11.ty-text-warning {:title "You administer this room"} (icon "crown" :size "xs") "admin"]
    :member [:span.t11.ty-text-- "member"]
    :author [:span.flex.items-center.gap-1.t11.ty-text-- {:title "Not a member: you read this room only through messages you wrote in it"}
             (icon "eye" :size "xs") "via your posts"]))

(def nav-reset
  "What belongs to the view being left: drafts, the open edit, the popover and the toast."
  (str "$loading=true, $info=false, $content='', $editId='', $editText='', $newMember='', $opening=false, "
       "document.getElementById('panel')?.replaceChildren(), document.getElementById('toast')?.replaceChildren()"))

(defn go
  "Client-side navigation: set the view signals, push the URL, reopen the stream."
  [signal value]
  (let [v (json/write-str value)]
    (str "evt.metaKey || evt.ctrlKey || evt.shiftKey || (evt.preventDefault(), $" signal " !== " v " && ("
         "$" signal "=" v ", " nav-reset ", "
         "history.pushState(null, '', '/?user=' + encodeURIComponent($user) + '&room=' + encodeURIComponent($room)), "
         "window.dispatchEvent(new Event('chat-nav'))))")))

(defn rooms-sidebar [user-key active rooms stats & [unread]]
  ;; Message counts come from the activity SQL, which the guards scope; member
  ;; counts from `count(members)` in `@search rooms`. Unread badges come from
  ;; the tab's own re-read (`unread-counts`).
  (let [uid (user-xid user-key)
        readable (into {} (map (juxt :room :messages)) stats)
        total (reduce + 0 (vals unread))]
    [:nav#rooms.flex.flex-col.gap-0.5 {:data-tour "rooms"}
     [:a.nav-link.room-link {:href (url "/" :user user-key :room "all") "data-on:click" (go "room" "all")
                             :aria-current (when (= "all" active) "page")}
      (icon "chat" :size "sm") [:span.grow "All rooms"]
      (when (pos? total) [:ty-tag {:size "xs" :flavor "danger" :title "unread"} (str total)])
      [:span.section-count (reduce + 0 (vals readable))]]
     (for [r rooms]
       [:a.nav-link.room-link.flex-col.items-stretch
        {:href (url "/" :user user-key :room (:xid r)) "data-on:click" (go "room" (:xid r))
         :aria-current (when (= (:xid r) active) "page")}
        [:span.flex.items-center.gap-2
         (icon "hash" :size "sm") [:span.grow (:name r)]
         (when (pos? (get unread (:xid r) 0))
           [:ty-tag {:size "xs" :flavor "danger" :title "unread"} (str (get unread (:xid r)))])
         [:span.section-count {:title "messages you can read"} (readable (:name r) 0)]]
        [:span.room-sub.flex.items-center.gap-3
         [:span.room-access (access-chip (access uid r))]
         [:span.room-stats.flex.items-center.gap-1 {:title "members"} (icon "users" :size "xs") (:member_count r 0)]]])
     (when (empty? rooms)
       [:div.hint.px-3.py-2 "No room lets you in yet."])
     ;; the tab title carries the unread total; re-run on every render
     [:div {:id (str "title-" (System/nanoTime)) :hidden true
            "data-init" (str "document.title=" (json/write-str (str (when (pos? total) (str "(" total ") "))
                                                                    "chat · " (display-name user-key))))}]]))

(declare room-of)

(defn instant [t] (try (java.time.Instant/parse (str t)) (catch Exception _ nil)))

(defn day-label [t]
  (if-let [i (instant t)]
    (let [d (.toLocalDate (.atZone i (java.time.ZoneId/systemDefault)))
          today (java.time.LocalDate/now)]
      (cond (= d today) "Today"
            (= d (.minusDays today 1)) "Yesterday"
            :else (.format d (java.time.format.DateTimeFormatter/ofPattern "EEE, d MMM yyyy" java.util.Locale/ENGLISH))))
    (subs (str t) 0 (min 10 (count (str t))))))

(defn clock [t]
  (if-let [i (instant t)]
    (.format (.atZone i (java.time.ZoneId/systemDefault)) (java.time.format.DateTimeFormatter/ofPattern "HH:mm"))
    (hhmm t)))

(defn msg-groups
  "Consecutive messages by one author, in one room, within five minutes, read
  as one group: one name, one avatar."
  [msgs]
  (reduce (fn [gs m]
            (let [g (peek gs) prev (peek (:msgs g))
                  same? (and prev
                             (= (get-in m [:author :xid]) (get-in prev [:author :xid]))
                             (= (room-of m) (room-of prev))
                             (= (day-label (:published-on m)) (day-label (:published-on prev)))
                             (let [a (instant (:published-on prev)) b (instant (:published-on m))]
                               (and a b (< (.getSeconds (java.time.Duration/between a b)) 300))))]
              (if same?
                (conj (pop gs) (update g :msgs conj m))
                (conj gs {:msgs [m]}))))
          [] msgs))

(defn msg-row [user-key rooms {:keys [xid content published-on author chat-room]}]
  (let [uid    (user-xid user-key)
        mine?  (= uid (:xid author))
        r      (first (filter #(= (:xid chat-room) (:xid %)) rooms))
        admin? (and r (= :admin (access uid r)))
        save   "@post('/edit?user=' + encodeURIComponent($user))"]
    [:div.msg {:id (str "m-" xid)}
     [:div.bubble {"data-show" (str "$editId !== '" xid "'") :title (time-str published-on)} content]
     (when mine?
       ;; the editor lives in the message; /edit-form seeds it with the text
       ;; as it is now, read as this user
       [:div.msg-edit {"data-show" (str "$editId === '" xid "'") :style {:display "none"}}
        [:ty-textarea {"data-bind" "editText" :size "sm" :rows "2" :resize "none" :maxlength "2000"
                       "data-on:keydown" (str "evt.target===el && (evt.key==='Escape' ? ($editId='') : "
                                              "evt.key==='Enter' && !evt.shiftKey && !evt.isComposing "
                                              "&& (evt.preventDefault(), " save "))")}]
        [:div.flex.items-center.justify-end.gap-2.mt-1.5
         [:span.hint.mr-auto "Enter saves · Esc cancels"]
         [:ty-button {:size "sm" :appearance "ghost" :flavor "neutral" "data-on:click" "$editId=''"} "Cancel"]
         [:ty-button {:size "sm" :flavor "primary" "data-on:click" save} "Save"]]])
     [:div.msg-actions {"data-show" (str "$editId !== '" xid "'")}
      [:button.icon-btn {:title "History"
                         "data-on:click" (str "@get('" (url "/history" :user user-key :msg xid) "')")} (icon "clock" :size "xs")]
      (when mine?
        [:button.icon-btn {:title "Edit"
                           "data-on:click" (str "@get('" (url "/edit-form" :user user-key :msg xid) "')")} (icon "pencil" :size "xs")])
      (when (or mine? admin?)
        [:button.icon-btn.danger
         {:title (if mine? "Delete" "Delete as room administrator")
          :data-tour (when (and admin? (not mine?)) "moderate")
          "data-on:click" (str "@post('" (url "/delete" :user user-key :msg xid) "')")}
         (icon (if (and admin? (not mine?)) "shield" "trash") :size "xs")])]]))

(defn msg-group [user-key rooms show-room? {:keys [msgs]}]
  (let [{:keys [author chat-room published-on]} (first msgs)
        k     (person-key (:xid author) (:name author))
        mine? (= (user-xid user-key) (:xid author))]
    [:div.msg-group {:class (when mine? "mine")}
     (avatar k "w-8 h-8 text-xs")
     [:div.msg-col
      [:div.msg-meta
       [:span.msg-author (display-name k)]
       (when show-room? [:span.msg-room (str "#" (:name chat-room))])
       [:span.msg-time (clock published-on)]]
      (for [m msgs] (msg-row user-key rooms m))]]))

(defn deleted-panel [user-key rooms]
  ;; The message read guard: its author, the room's members and administrators.
  ;; Reading a room only through your own posts shows only your own.
  (let [uid  (user-xid user-key)
        room (into {} (map (juxt :xid identity)) rooms)
        gone (filter (fn [{r :room author :author}]
                       (when-let [rm (room r)]
                         (or (= uid author) (#{:admin :member} (access uid rm)))))
                     @deleted-log)]
    (when (seq gone)
      [:div.mt-2.pt-3.border-t.ty-border-
       [:div.flex.items-center.gap-1.t11.ty-text--.mb-2.px-1
        (icon "trash" :size "xs") "recently deleted — recovered from /history"]
       [:div.flex.flex-col.gap-2
        (for [{:keys [xid]} (reverse gone)]
          [:div.flex.items-center.gap-2.opacity-60
           [:div.shrink-0.w-8.h-8.rounded-full.grid.place-items-center.ty-bg-neutral-.ty-text-
            (icon "trash" :size "xs")]
           [:div.px-3.py-1.rounded-2xl.ty-elevated.t13.italic.ty-text--.line-through
            (or (recover-deleted xid) "(unrecoverable)")]])]])))

;; Render #messages from the rows of the watch-query. No state — the rows ARE
;; the DB result, read AS this user; nothing is held client- or BFF-side.
(defn room-of [m] (get-in m [:chat-room :xid]))

(defn in-view
  "The rows the current view shows. The tab watches every room it may read
   (for its notifications); the view is one of them, or all."
  [active rows]
  (if (= "all" active) rows (filter #(= active (room-of %)) rows)))

(defn messages-pane [user-key active rooms rows]
  (let [visible (xids rooms)
        gone?   (and (not= "all" active) (not (contains? visible active)))]
    [:div#messages.flex.flex-col.gap-3.px-6.py-5
     (cond
       gone?
       [:div.flex.flex-col.items-center.gap-2.ty-text--.text-sm.text-center.py-10
        (icon "lock" :size "md")
        "This room is no longer visible to you — its guard just decided so."]

       (seq (in-view active rows))
       (let [groups (msg-groups (sort-by :published-on (in-view active rows)))]
         (loop [gs groups day nil out []]
           (if-let [g (first gs)]
             (let [d (day-label (:published-on (first (:msgs g))))]
               (recur (rest gs) d
                      (cond-> out
                        (not= d day) (conj [:div.day-sep [:span d]])
                        true (conj (msg-group user-key rooms (= "all" active) g)))))
             (seq out))))

       :else
       [:div.ty-text--.text-sm.text-center.py-10 "No messages in this view yet."])
     (deleted-panel user-key rooms)
     ;; bottom sentinel — id unique per RENDER (not per count, so edits and
     ;; refetches fire too) → Datastar re-runs data-init after every patch and
     ;; scrolls the ty-scroll-container to the latest message. MUST stay a
     ;; single expression (datastar compiles the value as `return (...)`);
     ;; `data-on:load`/`data-on-load` are DEAD in datastar v1 RC — data-init
     ;; is the on-mount hook.
     [:div {:id (str "end-" (System/currentTimeMillis))
            "data-init" "el.closest('ty-scroll-container')?.scrollToBottom?.(false)"}]]))

(defn conv-head
  "The conversation's title bar: the room, its description, and (below the
  laptop width) the button that opens the room panel."
  [_user-key active rooms]
  (let [r (first (filter #(= active (:xid %)) rooms))]
    [:div#conv-head.conv-head
     (icon (if r "hash" "chat") :size "sm")
     [:span.conv-name (if r (:name r) "All rooms")]
     [:span.conv-desc (cond r (:description r)
                            (= "all" active) "every room you can read, as one timeline")]
     [:button.chat-info-btn.icon-btn {:title "Members and counts" "data-on:click" "$info = !$info"}
      (icon "users" :size "sm")]]))

(defn compose [user-key active rooms]
  (let [r    (first (filter #(= active (:xid %)) rooms))
        send (str "$content.trim() && @post('" (url "/send" :user user-key :room active) "')")]
    [:div#compose.composer-wrap {:data-tour "compose" "data-signals" "{content:''}"}
     (if-not r
       [:div.composer.composer-off (icon "hash" :size "sm")
        [:span (if (= "all" active) "Pick a room on the left to send a message." "You cannot post here.")]]
       [:div.flex.flex-col.gap-1.5
        [:div.composer
         [:ty-textarea {"data-bind" "content" :size "sm" :rows "1" :resize "none" :class "flex-1" :maxlength "2000"
                        :min-height "38px" :max-height "160px"
                        :placeholder (str "Message #" (:name r))
                        "data-on:keydown" (str "evt.key==='Enter' && !evt.shiftKey && !evt.isComposing "
                                               "&& (evt.preventDefault(), " send ")")}]
         [:ty-button {:size "md" :flavor "primary" :title "Send" "data-attr:disabled" "!$content.trim()" "data-on:click" send}
          (icon "send" :size "sm")]]
        [:div.composer-hint
         (avatar user-key "w-4 h-4 text-[9px]")
         [:span "as " [:b (display-name user-key)] " in " [:b "#" (:name r)]]
         [:span.hidden.md:inline "· Enter sends, Shift+Enter breaks the line"]]])]))

(defn person-row [user-key room-xid admin-view? removable? {:keys [xid name]}]
  [:div.flex.items-center.gap-2.py-1
   (avatar (person-key xid name) "w-6 h-6 text-xs")
   [:span.text-sm.flex-1 (display-name (person-key xid name))]
   (when removable?
     [:ty-button {:size "xs" :appearance "ghost" :flavor (if admin-view? "danger" "neutral")
                  :title (if admin-view? "Remove from the room" "Only administrators may — try it")
                  "data-on:click" (str "@post('" (url "/member/remove" :user user-key :room room-xid :member xid) "')")}
      (icon "x" :size "xs")])])

(defn room-panel [user-key active rooms]
  (let [uid (user-xid user-key)
        r   (first (filter #(= active (:xid %)) rooms))]
    (if-not r
      [:div#room-panel.hint {:data-tour "members"}
       "Pick a room to see its administrators and members, and to try changing them."]
      (let [admin? (= :admin (access uid r))
            in-room (xids (:members r))
            candidates (remove #(contains? in-room (:xid %)) (vals @people))]
        [:div#room-panel.flex.flex-col.gap-4 {:data-tour "members"}
         [:div
          [:div.flex.items-center.gap-1.text-base.font-semibold (icon "hash" :size "sm") (:name r)]
          (when (:description r) [:p.hint.mt-1 (:description r)])]
         [:div
          [:div.section-title.flex.items-center.gap-1.mb-1 (icon "crown" :size "xs") "Administrators"]
          (for [p (:administrators r)] (person-row user-key (:xid r) admin? false p))]
         [:div
          [:div.section-title.flex.items-center.justify-between.mb-1
           [:span.flex.items-center.gap-1 (icon "users" :size "xs") "Members"]
           [:span.section-count (count (:members r))]]
          (for [p (:members r)] (person-row user-key (:xid r) admin? true p))
          (when (seq candidates)
            [:div.flex.gap-2.items-center.mt-2
             [:ty-select {:size "sm" :class "flex-1" :placeholder "Add someone…"
                          "data-on:change" "$newMember = evt.detail.value || ''"}
              (for [[k p] @people :when (some #(= (:xid p) (:xid %)) candidates)] [:ty-option {:value (:xid p)} (display-name k)])]
             [:ty-button {:size "md" :flavor (if admin? "primary" "neutral") :appearance (if admin? "solid" "outlined")
                          :title (if admin? "Add to the room" "Only administrators may — try it")
                          "data-on:click" (str "$newMember && @post('" (url "/member/add" :user user-key :room (:xid r)) "')")}
              (icon "user-plus" :size "sm")]])
          (when-not admin?
            [:p.hint.mt-2 "Only this room's administrators may change who is in it. The buttons are not hidden — try them, the engine answers."])]]))))

(defn activity-panel [user-key stats]
  [:div#activity.flex.flex-col.gap-2 {:data-tour "activity"}
   [:div.section-title.flex.items-center.gap-1 (icon "chart" :size "xs") (str "What " (display-name user-key) " can count")]
   (if (seq stats)
     [:table.stats.w-full
      [:thead [:tr.ty-text--.t11
               [:th.text-left.font-normal "room"] [:th.text-right.font-normal "msgs"]
               [:th.text-right.font-normal "authors"] [:th.text-right.font-normal "last"]]]
      [:tbody
       (for [{:keys [room messages authors] :as row} stats]
         [:tr [:td.py-1 (str "#" room)] [:td.text-right messages] [:td.text-right authors]
          [:td.t11.faint (clock (or (:last-post row) (:last_post row)))]])
       [:tr.border-t.ty-border-
        [:td.py-1.flex.items-center.gap-1 (icon "sigma" :size "xs")]
        [:td.text-right.font-semibold (reduce + 0 (map :messages stats))] [:td] [:td]]]]
     [:div.t13.ty-text-- "Nothing readable to count."])
   [:p.hint
    "One SQL template for everyone (" [:code "room/activity"] " in chat.xsql). "
    "The engine injects each user's guards into it, so these are " user-key "'s numbers. Switch user and compare."]])

(defn toast
  "The engine's answer to a write, as it arrived: code, category, message."
  [{:keys [kind code category message]}]
  [:div#toast.toast-stack.top
   (when message
     [:div.toast {:class (if (= kind :error) "err" "ok")}
      (icon (if (= kind :error) "alert" "shield") :size "sm" :cls (if (= kind :error) "ty-text-danger" "ty-text-success"))
      [:div.flex-1
       [:div message]
       (when code [:div.toast-code code (when category (str " · " category))])
       (when (= "iam" category)
         [:div.hint.mt-1 "Refused by the engine: a guard in the model, not a check in this app."])]
      [:button.toast-close {"data-on:click" "@get('/clear-toast')"} (icon "x" :size "xs")]])])

;; Notifications are appended into #notifications and remove themselves:
;; separate from #toast, which carries the engine's answer to a write.
(defn notification [user-key {:keys [content author chat-room]}]
  (let [k (person-key (:xid author) (:name author))]
    [:div.toast.notify
     {:id (str "n-" (System/nanoTime)) "data-init" "setTimeout(() => el.remove(), 7000)"}
     (avatar k "w-7 h-7 text-xs")
     [:a.flex.flex-col.gap-0.5.flex-1 {:href (url "/" :user user-key :room (:xid chat-room))
                                       "data-on:click" (go "room" (:xid chat-room))}
      [:span.hint.flex.items-center.gap-1 (icon "bell" :size "xs") (display-name k) " in #" (:name chat-room)]
      [:span.ty-text content]]
     [:button.toast-close {"data-on:click" "el.parentElement.remove()"} (icon "x" :size "xs")]]))

(defn wakes-badge [n]
  [:span#wakes.pill {:data-tour "wakes" :title "Times this tab's message subscription woke and re-read its rows"}
   [:span.live-dot] (str "woke " n "×")])

;; the cast: one link per person, the acting one current
(defn user-switcher [active room]
  [:nav#cast.flex.items-center.gap-0.5 {:data-tour "cast"}
   (for [[k _] @people]
     [:a.nav-link.flex.items-center.gap-2
      {:aria-current (when (= k active) "page")
       :href (url "/" :user k :room (or room "all"))
       "data-on:click" (go "user" k)}
      (avatar k "w-6 h-6 text-[10px]")
      [:span (display-name k)]])])

(defn can-read? [r uid] (#{:admin :member} (access uid r)))

(defn tour-room
  "Where the tour starts: a room of `user-key` with someone else in it and
   someone outside it, so the notification steps have both to show."
  [user-key rooms]
  (let [uid (user-xid user-key)
        others (remove #(= uid (:xid %)) (vals @people))
        fits? (fn [r] (let [in (xids (concat (:members r) (:administrators r)))]
                        (and (some #(in (:xid %)) others) (some #(not (in (:xid %))) others))))]
    (or (:xid (first (filter #(and (can-read? % uid) (fits? %)) rooms)))
        (:xid (first rooms))
        "all")))

(defn tour-link [user-key active rooms]
  [:ty-button#tour-link {:size "sm" :flavor "success" :data-tour "topbar-tour"
                         :onclick (str "location.href=" (pr-str (url "/" :user user-key :room (tour-room user-key rooms) :tour 1)))}
   (icon "compass" :size "sm") "Take the tour"])

(defn tour-peers
  "The two windows the tour opens for the room in view: someone in it (opened
   on another of their rooms, so the message arrives as a notification) and
   someone outside it (whose tab never wakes). Re-sent with every stream,
   because the view changes without a page load."
  [user-key active rooms]
  (let [uid (user-xid user-key)
        r (first (filter #(= active (:xid %)) rooms))
        in (when r (xids (concat (:members r) (:administrators r))))
        others (remove #(= uid (:xid %)) (vals @people))
        open-on (fn [p]
                  (when p
                    (let [theirs (map :xid (filter #(can-read? % (:xid p)) (rooms-of (:name p))))]
                      (url "/" :user (:name p) :room (or (first (remove #{active} theirs)) "all") :peer 1))))
        peers (when r {:peer (open-on (first (filter #(in (:xid %)) others)))
                       :outsider (open-on (first (remove #(in (:xid %)) others)))})]
    [:div#tour-peers {:hidden true "data-init" (str "window.CHAT_PEERS = " (json/write-str (or peers {})))}]))

(defn whoami-chip [user-key]
  (let [{:keys [name roles superuser]} (try (syn/whoami :acting-as (user-xid user-key))
                                            (catch Exception _ nil))]
    [:span#whoami.pill {:data-tour "whoami"
                        :title "whoami over acting_as: who the engine thinks this request is"}
     (icon "shield" :size "xs")
     [:span "engine sees " [:b name] (when (seq roles) (str " · " (str/join ", " roles)))
      (when superuser " · superuser")]]))

;; examples/shared/ (tools-rail.js, scenario.js, tour.js) resolved relative to THIS
;; source file, not the working directory — see examples/shared/README.md.
;; *file* is what the self-run check at the bottom of this file already
;; compares against babashka.file, so it's reliable here too.
(defn shared-asset [name]
  (io/file (.getParentFile (io/file *file*)) ".." ".." "shared" name))

(defn serve-js [name]
  {:status 200
   :headers {"Content-Type" "application/javascript; charset=utf-8"
             "Cache-Control" "no-store"}
   :body (slurp (shared-asset name))})

;; A locally built web-component bundle, when examples/scripts/build-tooling.sh
;; has dropped one — the loop for testing a component change before
;; @synthigy/tooling is republished. `page` points the rail here only when the
;; file exists, so deleting it reverts to the CDN.
(defn local-bundle? []
  (.isFile (shared-asset (str "vendor" java.io.File/separator "tooling"
                              java.io.File/separator "tooling.js"))))

(defn serve-vendor [uri]
  (let [name (subs uri (count "/vendor/tooling/"))
        f    (shared-asset (str "vendor" java.io.File/separator "tooling"
                                java.io.File/separator name))]
    (if (and (.isFile f) (not (str/includes? name "..")))
      {:status 200
       :headers {"Content-Type" (if (str/ends-with? name ".css")
                                  "text/css; charset=utf-8"
                                  "application/javascript; charset=utf-8")
                 "Cache-Control" "no-store"}
       :body (slurp f)}
      {:status 404 :body "not found"})))

;; The domain's own .xsql — the exact file `bb gen` reads. Served so the
;; tools rail can open it as a data-console workspace: the visitor sees that
;; these queries are what shape the data this page renders.
(defn serve-xsql [uri]
  (let [name (subs uri (count "/xsql/"))
        f    (io/file (.getParentFile (io/file *file*)) ".." "xsql" name)]
    (if (and (str/ends-with? name ".xsql")
             (not (str/includes? name ".."))
             (.isFile f))
      {:status 200
       :headers {"Content-Type" "text/plain; charset=utf-8"
                 "Cache-Control" "no-store"}
       :body (slurp f)}
      {:status 404 :body "not found"})))

;; shared tools rail + guided tour config — see examples/shared/README.md.
;; tour targets match the data-tour attributes above.
(def tools-and-tour-js
  ;; endpoint is the Synthigy engine's own address — the tools rail's
  ;; components talk to it directly, not to this BFF (examples/shared/
  ;; README.md); this demo runs standalone (no hub in front) so it would
  ;; otherwise default to its own origin and 404 on every /data call.
  (str "window.SYNTHIGY_TOOLS = { endpoint: " (json/write-str public-endpoint)
       ", xsql: [\"/xsql/chat.xsql\"], dataset: \"Synthigy Chat\""
       (when (local-bundle?)
         ", bundle: \"/vendor/tooling/tooling.js\", bundleCss: \"/vendor/tooling/tooling.css\"")
       " };
window.SYNTHIGY_TOUR = \"/tour.json\";
window.CHAT_PEERS = {};
function chatOpen(slot, left) { var u = window.CHAT_PEERS[slot];
  if (u) window.open(u, 'chat-' + slot, 'popup,noopener,width=560,height=820,left=' + left + ',top=60'); }
window.CHAT_TOUR_ACTIONS = { 'open-peer': function () { chatOpen('peer', 40) },
                             'open-outsider': function () { chatOpen('outsider', 640) } };"))

;; retry ~forever with capped backoff, so a BFF restart doesn't leave the tab deaf
(def open-stream
  (str "@get('/stream', {filterSignals: {include: /^(user|room)$/}, openWhenHidden: true, "
       "retryMaxCount: 1000000, retryMaxWait: 10000})"))

(def chat-css
  "What is this app's own; the look is examples/shared/theme.css. Raw, so
  hiccup does not escape the child combinators."
  "
.t13 { font-size: 13px; } .t11 { font-size: 11px; }
.nav-link { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 6px; font-size: 0.88rem; }
.nav-link .grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.room-link { padding: 8px 10px; }
.room-sub { padding-left: 26px; font-size: 0.74rem; color: var(--ty-text-faint); }
.room-sub ty-icon { opacity: .8; }
.icon-btn { background: none; border: 0; padding: 4px; cursor: pointer; color: var(--ty-text-faint); border-radius: 6px; display: inline-flex; }
.icon-btn:hover { color: var(--ty-text); background: var(--ty-surface-floating); }
.icon-btn.danger:hover { color: var(--ty-color-danger); }
#panel:empty { display: none; }
#live { transition: opacity .15s; }
#live.loading { opacity: .55; pointer-events: none; }
ty-icon:not(:defined) { display: inline-flex; width: 1em; height: 1em; }
ty-icon:not(:defined) svg { width: 100%; height: 100%; }

/* messages */
.day-sep { display: flex; align-items: center; gap: 12px; margin: 10px 0 2px; font: 500 0.7rem/1 var(--font-mono);
  letter-spacing: .08em; text-transform: uppercase; color: var(--ty-text-faint); }
.day-sep::before, .day-sep::after { content: ''; flex: 1; height: 1px; background: var(--ty-border-soft); }
.msg-group { display: flex; align-items: flex-start; gap: 10px; max-width: 78%; }
.msg-group.mine { flex-direction: row-reverse; align-self: flex-end; }
.msg-col { display: flex; flex-direction: column; gap: 3px; min-width: 0; align-items: flex-start; }
.msg-group.mine .msg-col { align-items: flex-end; }
.msg-meta { display: flex; align-items: baseline; gap: 8px; font-size: 0.76rem; padding: 0 4px; }
.msg-author { font-weight: 600; color: var(--ty-text); }
.msg-room { font: 500 0.7rem var(--font-mono); color: var(--ty-color-primary); }
.msg-time { font: 0.7rem var(--font-mono); color: var(--ty-text-faint); }
.msg { position: relative; display: flex; flex-direction: column; max-width: 100%; }
.msg-group.mine .msg { align-items: flex-end; }
.bubble { padding: 7px 12px; border-radius: 14px; font-size: 0.9rem; line-height: 1.45; overflow-wrap: anywhere; white-space: pre-wrap;
  background: var(--ty-surface-elevated); border: 1px solid var(--ty-border-soft); border-top-left-radius: 5px; }
.msg-group.mine .bubble { background: var(--ty-bg-primary-soft); border-color: transparent; border-top-left-radius: 14px; border-top-right-radius: 5px; }
.msg + .msg .bubble { border-top-left-radius: 14px; }
.msg-group.mine .msg + .msg .bubble { border-top-right-radius: 14px; }
.msg-actions { position: absolute; top: -12px; right: 6px; display: flex; gap: 2px; padding: 2px; border-radius: 8px;
  background: var(--ty-surface-floating); border: 1px solid var(--ty-border); opacity: 0; transition: opacity .12s; }
.msg-group.mine .msg-actions { right: auto; left: 6px; }
.msg:hover .msg-actions, .msg:focus-within .msg-actions { opacity: 1; }
.msg-edit { width: min(520px, 70vw); }

/* conversation head */
.conv-head { display: flex; align-items: center; gap: 8px; padding: 12px 24px; border-bottom: 1px solid var(--ty-border-soft); min-height: 49px; }
.conv-name { font-weight: 600; }
.conv-desc { flex: 1; min-width: 0; color: var(--ty-text-faint); font-size: 0.84rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conv-head .chat-info-btn { margin-left: auto; }

/* composer */
.composer-wrap { padding: 10px 24px 16px; }
.composer { display: flex; align-items: flex-end; gap: 8px; padding: 6px; border-radius: 14px;
  background: var(--ty-surface-content); border: 1px solid var(--ty-border); }
.composer:focus-within { border-color: var(--ty-color-primary); }
.composer-off { align-items: center; padding: 12px 14px; color: var(--ty-text-faint); font-size: 0.86rem; gap: 10px; }
.composer-hint { display: flex; align-items: center; gap: 6px; padding: 0 6px; font-size: 0.74rem; color: var(--ty-text-faint); }
.composer-hint b { color: var(--ty-text-soft); font-weight: 600; }

/* panels */
.chat-open-form { padding: 10px; border-radius: 10px; background: var(--ty-surface-content); border: 1px solid var(--ty-border); }
table.stats { border-collapse: collapse; font-size: 0.84rem; }
table.stats th { font: 500 0.68rem var(--font-mono); color: var(--ty-text-faint); text-align: right; padding: 4px 0; }
table.stats th:first-child, table.stats td:first-child { text-align: left; }
table.stats td { padding: 5px 0; border-top: 1px solid var(--ty-border-soft); text-align: right; }
.history-pop { position: fixed; bottom: 84px; right: 24px; z-index: 50; width: 320px; padding: 16px; border-radius: 12px;
  background: var(--ty-surface-floating); border: 1px solid var(--ty-border); box-shadow: 0 20px 50px -14px rgba(0,0,0,.6); }
.history-row { border-left: 2px solid var(--ty-color-primary); padding-left: 10px; font-size: 0.86rem; }
.notify { border-left-color: var(--ty-color-primary); }
.chat-info-btn, .chat-info-close { display: none; }

/* A laptop: the room panel becomes a sheet behind the members button. */
@media (max-width: 1180px) {
  .chat-info-btn { display: grid; place-items: center; }
  .chat-panel { display: none !important; }
  .chat-panel.open { display: flex !important; position: fixed; top: 0; right: 0; bottom: 0; z-index: 9998; width: min(360px, 100vw) !important;
    background: var(--ty-surface-content); box-shadow: -12px 0 40px rgba(0,0,0,.5); }
  .chat-info-close { display: flex; align-self: flex-end; }
}
/* A phone: an app screen, no page scroll. The cast scrolls sideways under
   the header, the rooms are one sideways strip, the conversation takes the
   rest with the composer at the bottom. !important: Tailwind's CDN styles
   load after this sheet. */
@media (max-width: 760px) {
  body { height: 100dvh !important; }
  .topbar { flex-wrap: wrap; gap: 8px 12px !important; padding: 8px 12px !important; }
  #whoami, .brand-sub { display: none !important; }
  .cast-wrap { order: 10; flex: 0 0 100% !important; overflow-x: auto; scrollbar-width: none; }
  #cast { width: max-content; }
  .conv-head { padding: 8px 12px; }
  #live { flex-direction: column; }
  .chat-rooms { width: auto !important; flex-direction: row !important; flex-wrap: wrap; align-items: center; border-right: 0 !important;
    border-bottom: 1px solid var(--ty-border); padding: 6px 8px; }
  .chat-rooms-head { padding: 0 !important; }
  .chat-rooms-label { display: none; }
  .chat-open-form { position: absolute; left: 8px; right: 8px; z-index: 30; margin-top: 40px; box-shadow: 0 10px 30px rgba(0,0,0,.45); }
  .chat-rooms-list { flex: 1; min-width: 0; overflow-x: auto !important; overflow-y: hidden !important; padding: 0 4px !important; scrollbar-width: none; }
  #rooms { flex-direction: row !important; width: max-content; }
  #rooms .room-link { flex-direction: row !important; white-space: nowrap; }
  .room-sub, #rooms .section-count { display: none !important; }
  .chat-main { flex: 1 !important; min-height: 0; }
  #messages { padding: 12px !important; }
  .msg-group { max-width: 92%; }
  .composer-wrap { padding: 8px 10px 10px; }
  .chat-panel.open { top: auto; left: 0; width: auto !important; max-height: 78dvh; border-radius: 16px 16px 0 0; }
  footer { padding: 6px 10px !important; }
  .footer-credit { display: none; }
}
")

(def tyrell "1.0.0-rc.22")

(defn page [user-key active peer?]
  (reset! people (cast-directory))
  (let [{:keys [rooms activity]} (room/overview {} :acting-as (user-xid user-key))
        room-xids (if (= "all" active) (map :xid rooms) [active])
        rows (messages-of user-key (filter (xids rooms) room-xids))
        cdn (str "https://cdn.jsdelivr.net/npm/tyrell-components@" tyrell)]
    (str "<!doctype html>"
         (h/html
          [:html {:lang "en" :class "dark" :data-theme "dark"}
           [:head
            [:meta {:charset "utf-8"}]
            [:meta {:name "viewport" :content "width=device-width, initial-scale=1"}]
            [:title (str "chat · " (display-name user-key))]
            ;; A window the tour opened as someone else starts with a copy of
            ;; the opener's sessionStorage: drop it, or the tour (and the
            ;; opener's open tool) would resume in here too.
            (when peer? [:script "try{sessionStorage.clear()}catch(e){}"])
            ;; the examples' shared look: examples/shared/README.md
            [:link {:rel "stylesheet" :href (str cdn "/css/tyrell.css")}]
            [:link {:rel "stylesheet" :href (str cdn "/css/tyrell-theme.css")}]
            [:script {:type "module" :src (str cdn "/dist/tyrell.js")}]
            [:script {:type "module" :src "https://cdn.jsdelivr.net/gh/starfederation/datastar@v1.0.2/bundles/datastar.js"}]
            [:script {:src "https://cdn.tailwindcss.com"}]
            [:script "tailwind.config = { corePlugins: { preflight: false } }"]
            [:link {:rel "stylesheet" :href "/theme.css"}]
            [:style (hu/raw-string chat-css)]]
           [:body.ty-canvas.h-screen.flex.flex-col.overflow-hidden
            {"data-signals" (json/write-str {:user user-key :room active :loading false :info false
                                             :editId "" :editText "" :newMember "" :opening false
                                             :roomName "" :roomDescription ""})}
            ;; ── topbar: examples · brand · the cast · whoami · wakes · tour ──
            [:header.topbar.flex.items-center.px-6.py-3.gap-5.shrink-0
             (when examples-url
               [:a.back-link.flex.items-center.gap-1 {:href examples-url :data-tour "examples"}
                (icon "back" :size "xs") "examples"])
             [:a.brand.flex.items-center.gap-2.shrink-0.font-semibold
              {:href (url "/" :user user-key :room "all") :style {:font-size "1.02rem" :letter-spacing "-0.01em"}}
              (icon "chat" :size "md") [:span "chat"]]
             [:div.cast-wrap.flex-1.min-w-0 (user-switcher user-key active)]
             (whoami-chip user-key)
             (wakes-badge 0)
             (if peer? [:span#tour-link] (tour-link user-key active rooms))]
            ;; ── three columns: rooms · conversation · room + activity ──
            ;; data-init opens the live DB-backed stream; navigation reopens it.
            ;; One URL on purpose: datastar 1.0.2 cancels the previous request
            ;; by method+URL, so user and room travel as signals.
            [:div#live.flex-1.flex.min-h-0
             {"data-init" open-stream
              "data-on:chat-nav__window" open-stream
              "data-on:popstate__window" (str "$user = new URLSearchParams(location.search).get('user') || $user; "
                                              "$room = new URLSearchParams(location.search).get('room') || 'all'; "
                                              nav-reset "; " open-stream)
              "data-class:loading" "$loading"}
             ;; the tour's open-room step anchors on the whole sidebar: on the
             ;; small header row its popover sat over the form that + unfolds
             [:aside.chat-rooms.w-72.shrink-0.divider-r.flex.flex-col.min-h-0 {:data-tour "open-room"}
              [:div.chat-rooms-head.px-4.pt-4.pb-2.flex.flex-col.gap-2
               [:div.flex.items-center.justify-between.pl-2
                [:span.chat-rooms-label.section-title "Rooms"]
                [:button.icon-btn {:title "Open a room" "data-on:click" "$opening = !$opening"}
                 (icon "plus" :size "sm")]]
               [:div.chat-open-form.flex.flex-col.gap-2 {"data-show" "$opening" :style {:display "none"}}
                [:ty-input {"data-bind" "roomName" :size "sm" :placeholder "Name (unique)" :maxlength "60"}]
                [:ty-input {"data-bind" "roomDescription" :size "sm" :placeholder "Description"}]
                [:div.flex.justify-end.gap-2
                 [:ty-button {:size "sm" :appearance "ghost" :flavor "neutral" "data-on:click" "$opening = false"} "Cancel"]
                 [:ty-button {:size "sm" :flavor "primary" "data-attr:disabled" "!$roomName.trim()"
                              "data-on:click" "$roomName.trim() && @post('/room/open?user=' + encodeURIComponent($user))"}
                  "Open"]]]]
              [:div.chat-rooms-list.flex-1.overflow-y-auto.px-3.pb-3 (rooms-sidebar user-key active rooms activity)]
]
             [:main.chat-main.flex-1.flex.flex-col.min-h-0.min-w-0
              (conv-head user-key active rooms)
              ;; relative flex box → ty-scroll-container fills it absolutely, so its
              ;; height is DEFINITE (= the box), which is what .scroll-wrapper's
              ;; height:100% needs. Resizes with the flex box; no JS.
              [:div.relative.flex-1.min-h-0
               [:ty-scroll-container.absolute.inset-0 {:custom-scrollbar "true" :data-tour "messages"}
                (messages-pane user-key active rooms rows)]]
              (compose user-key active rooms)]
             [:aside.chat-panel.w-80.shrink-0.divider-l.overflow-y-auto.p-5.flex.flex-col.gap-7
              {"data-class:open" "$info"}
              [:button.chat-info-close.icon-btn.items-center.gap-1 {"data-on:click" "$info = false"} (icon "x" :size "xs") "Close"]
              (room-panel user-key active rooms)
              (activity-panel user-key activity)]]
            [:footer.px-6.py-3.shrink-0.flex.flex-wrap.items-center.gap-3.justify-between {:style {:font-size "0.8em"}}
             [:div#footer-tools.flex.flex-wrap.items-center.gap-2]
             [:span.footer-credit "one client, " [:code "acting_as"] " per person · RLS · live · notifications · SQL · components by tyrell, reactivity by datastar"]]
            ;; history popover (patched in by /history) and the write toast
            [:div#panel {:data-tour "history"}]
            (toast nil)
            [:div#notifications.toast-stack.bottom]
            [:div#tour-peers]
            [:script (hu/raw-string tools-and-tour-js)]
            [:script {:src "/tools-rail.js"}]
            [:script {:src "/chrome.js"}]
            [:script {:src "/scenario.js"}]
            [:script (hu/raw-string "window.SynthigyScenario && SynthigyScenario.register({actions: window.CHAT_TOUR_ACTIONS});")]]]))))

(defn history-panel [_user-key xid]
  [:div#panel.history-pop
   {:data-tour "history"}
   [:div.flex.items-center.gap-1.mb-3
    (icon "clock" :size "sm" :cls "ty-text-primary")
    [:span.section-title "Edit history"]
    [:button.toast-close.ml-auto {"data-on:click" "@get('/clear-panel')"}
     (icon "x" :size "xs")]]
   (let [vs (content-history xid)]
     (if (seq vs)
       [:div.flex.flex-col.gap-2
        (for [{:keys [ts value]} vs]
          [:div.history-row
           [:div.mono.faint.t11 (time-str ts)]
           [:div value]])]
       [:p.hint "No history yet (audit drain may lag a moment)."]))])

;; ── Datastar SSE ───────────────────────────────────────────────────────────

(defn frag->html [hiccup] (str (h/html hiccup)))

(defn patch-elements [& hiccups]
  ;; SSE framing: a data value may not contain raw line breaks — multiline
  ;; HTML (e.g. a chat message with line breaks) must be split into one
  ;; `data: elements <line>` per line or everything after the first break is
  ;; silently dropped. CR, LF and CRLF all end an SSE line: a lone CR left
  ;; inside one line would let message content inject SSE fields. Several
  ;; top-level elements in one event are each morphed into their id.
  (str "event: datastar-patch-elements\n"
       (->> (str/split (apply str (map frag->html hiccups)) #"\r\n|\r|\n")
            (map #(str "data: elements " %))
            (str/join "\n"))
       "\n\n"))

(defn append-to
  "One element appended into `selector`, same line framing as patch-elements."
  [selector hiccup]
  (str "event: datastar-patch-elements\ndata: selector " selector "\ndata: mode append\n"
       (->> (str/split (frag->html hiccup) #"\r\n|\r|\n") (map #(str "data: elements " %)) (str/join "\n"))
       "\n\n"))

(defn patch-signals [m]
  (str "event: datastar-patch-signals\ndata: signals " (json/write-str m) "\n\n"))

(def sse-headers {"Content-Type" "text/event-stream" "Cache-Control" "no-cache"})

(defn sse-response [& events]
  {:status 200 :headers sse-headers :body (apply str events)})

(defn write!
  "Run a write: {:ok? bool :toast hiccup}, the toast carrying the engine's
  answer, refusal included."
  [f ok-message]
  (try
    (f)
    {:ok? true :toast (toast {:kind :ok :message ok-message})}
    (catch clojure.lang.ExceptionInfo e
      (let [{:keys [code category]} (ex-data e)]
        {:ok? false
         :toast (toast {:kind :error :code code :category (some-> category name) :message (ex-message e)})}))))

(defn engine-answer [f ok-message] (:toast (write! f ok-message)))

(defn answer-and-reset
  "The write's toast, and the form's signals reset only when it went through:
  a refused write keeps what the person typed."
  [f ok-message reset]
  (let [{:keys [ok? toast]} (write! f ok-message)]
    (if ok?
      (sse-response (patch-elements toast) (patch-signals reset))
      (sse-response (patch-elements toast)))))

;; ── Live stream: one per open tab ─────────────────────────────────────────

;; Each open tab gets three live, RLS-scoped watch-queries (DB-backed atoms),
;; all read AS this tab's user. Any change re-renders the live fragments.
;;
;; The message watch covers EVERY room the user may read, not only the one in
;; view — that is what its notifications come from — and it is scoped to those
;; rooms' RECORDS (plus the rows it shows) instead of the whole entity: a
;; message posted to any other room raises no event for this tab at all. When
;; the room watch changes that set (a membership change, live), the message
;; watch is reopened over the new set.

(defn newest [rows] (reduce #(if (pos? (compare %2 %1)) %2 %1) "" (keep :published-on rows)))

(defn mark-seen!
  "Whatever the view shows counts as read."
  [uid active rooms rows]
  (doseq [r (if (= "all" active) (map :xid rooms) [active])]
    (let [n (newest (filter #(= r (room-of %)) rows))]
      (swap! last-seen update-in [uid r] #(if (pos? (compare n (or % ""))) n %)))))

(defn unread-counts
  "Per room: messages by others, newer than what this user last had in view."
  [uid rooms rows]
  (into {} (for [{r :xid} rooms
                 :let [seen (get-in @last-seen [uid r] "")]]
             [r (count (filter #(and (= r (room-of %))
                                     (not= uid (get-in % [:author :xid]))
                                     (pos? (compare (str (:published-on %)) seen)))
                               rows))])))

(defn close-messages!
  "Close a message watch. SDK 0.2.2: with :track-rows, a refetch still in
   flight when the watch closes re-registers its interest WITHOUT a channel,
   and the next event then throws inside the shared dispatch loop, so no
   watch in this process gets it. Dropping the SDK's own track-rows hook
   first keeps a late refetch from coming back."
  [w]
  (remove-watch w ::render)
  (remove-watch w :synthigy.client/track-rows)
  (syn/close-watch! w))

(defn release!
  "Closes a stream's watches once, whichever of on-open and on-close gets here last."
  [ch]
  (let [[old _] (swap-vals! conns dissoc ch)]
    (when-let [[rooms-w stats-w msgs-w closed?] (get old ch)]
      (reset! closed? true)
      (remove-watch rooms-w ::rescope)
      (remove-watch stats-w ::render)
      (syn/close-watch! rooms-w)
      (syn/close-watch! stats-w)
      (some-> @msgs-w close-messages!))))

(defn stream [req user-key active]
  (let [uid (user-xid user-key)
        closed? (atom false)]
    (http/as-channel req
                     {:on-open
                      (fn [ch]
                        (http/send! ch {:status 200 :headers sse-headers} false)
                        (try
                          (let [rooms-w (room/watch-rooms {} :acting-as uid :relations room-relations)
                                stats-w (room/watch-activity {} :acting-as uid :relations room-relations)
                                msgs-w  (atom nil)
                                scope   (atom nil)
                                seen    (atom #{})          ; xids this tab has already shown or counted
                                wakes   (atom 0)
                                render! (fn [& [extra]]
                                          (let [rooms @rooms-w
                                                rows  (some-> @msgs-w deref)]
                                            (mark-seen! uid active rooms rows)
                                            ;; Three watches call this from three threads; one
                                            ;; send at a time, or their SSE frames interleave and
                                            ;; the browser drops the garbled event.
                                            (try
                                              (locking ch
                                              (http/send! ch (str (patch-elements (rooms-sidebar user-key active rooms @stats-w
                                                                                                 (unread-counts uid rooms rows))
                                                                                  (messages-pane user-key active rooms rows)
                                                                                  (conv-head user-key active rooms)
                                                                                  (compose user-key active rooms)
                                                                                  (room-panel user-key active rooms)
                                                                                  (activity-panel user-key @stats-w)
                                                                                  (wakes-badge @wakes))
                                                                  extra)
                                                          false))
                                              (catch Throwable _ nil))))
                                ;; A real wake-up of the message watch: count it, and
                                ;; raise a notification for each new message by someone
                                ;; else that is not already in view.
                                on-messages! (fn [rows]
                                               (swap! wakes inc)
                                               ;; vec: realized NOW, before `seen` takes these rows in
                                               (let [fresh (vec (remove #(or (@seen (:xid %))
                                                                             (= uid (get-in % [:author :xid])))
                                                                        rows))]
                                                 (swap! seen into (map :xid rows))
                                                 (render! (apply str (for [m fresh
                                                                           :when (not= active "all")
                                                                           :when (not= active (room-of m))]
                                                                       (append-to "#notifications" (notification user-key m)))))))
                                ;; Called from on-open and from the room watch's thread:
                                ;; under a lock, so two calls can't both open a watch.
                                rescope! (fn [rooms]
                                           (locking scope
                                           (let [wanted (xids rooms)]
                                             (when (and (not @closed?) (not= wanted @scope))
                                               (reset! scope wanted)
                                               (doseq [r wanted]  ; a room first seen now starts read
                                                 (swap! last-seen update-in [uid r] #(or % (str (java.time.Instant/now)))))
                                               (some-> @msgs-w close-messages!)
                                               (reset! msgs-w
                                                       (when (seq wanted)
                                                         (let [w (message/watch-list {:rooms (vec wanted)}
                                                                                     :acting-as uid
                                                                                     :entity-track false
                                                                                     :records (vec wanted)
                                                                                     :track-rows true)]
                                                           ;; what the new watch starts with is not news
                                                           (swap! seen into (map :xid @w))
                                                           (doto w (add-watch ::render (fn [_ _ _ rows] (on-messages! rows)))))))))))]
                            (rescope! @rooms-w)
                            (add-watch rooms-w ::rescope (fn [_ _ _ rooms] (rescope! rooms) (render!)))
                            (add-watch stats-w ::render (fn [_ _ _ _] (render!)))
                            (swap! conns assoc ch [rooms-w stats-w msgs-w closed?])
                            (render!)
                            ;; navigation reopens this stream without a page load: the
                            ;; user-bound header follows it here. A false send means the
                            ;; client left during on-open, before on-close could find us.
                            (when-not (locking ch (http/send! ch (str (patch-elements (user-switcher user-key active)
                                                                          (whoami-chip user-key)
                                                                          (tour-link user-key active @rooms-w)
                                                                          (tour-peers user-key active @rooms-w))
                                                          (patch-signals {:loading false}))
                                                  false))
                              (release! ch)))
                        (catch Exception e
                          (release! ch)
                          (http/send! ch (str (patch-elements (toast {:kind :error :message (ex-message e)}))
                                              (patch-signals {:loading false}))
                                      false)
                          (http/close ch))))
                      :on-close
                      (fn [ch _]
                        (reset! closed? true)
                        (release! ch))})))

;; ── HTTP ─────────────────────────────────────────────────────────────────

(defn signals [req]
  (let [raw (some-> (:body req) slurp)]
    (when-not (str/blank? raw) (json/read-str raw))))

(defn qp [qs]
  (when qs (into {} (for [p (str/split qs #"&") :let [[k v] (str/split p #"=" 2)]]
                      [k (try (some-> v (java.net.URLDecoder/decode "UTF-8"))
                              (catch Exception _ nil))]))))

(def xid-pattern #"[1-9A-HJ-NP-Za-km-z]{22}")

(defn readable-message
  "Message `xid` if `user-key` may read it — the same RLS-scoped read the page does."
  [user-key xid]
  (when xid
    (first (filter #(= xid (:xid %)) (messages-of user-key (map :xid (rooms-of user-key)))))))

(def user-routes #{"/stream" "/history" "/edit-form" "/send" "/edit" "/delete"
                   "/member/add" "/member/remove" "/room/open"})

(defn route [{:keys [uri request-method] :as req} q user active]
  (case [request-method uri]
    [:get "/"]            (cond
                            user {:status 200 :headers {"Content-Type" "text/html; charset=utf-8"}
                                  :body (page user active (= "1" (get q "peer")))}
                            ;; keep the rest of the query: the tools' OAuth sign-in comes
                            ;; back to "/?code=…&state=…", and dropping those strands it
                            (seq @people) {:status 302 :headers {"Location" (str (url "/" :user (first (keys @people)) :room active)
                                                                                 (some->> (some-> (:query-string req) (str/split #"&"))
                                                                                          (remove #(re-find #"^(user|room)=" %))
                                                                                          seq (str/join "&") (str "&")))}}
                            :else {:status 503 :headers {"Content-Type" "text/plain; charset=utf-8"}
                                   :body "No chat cast on this engine yet: run `bb setup`, then restart the BFF."})
    ;; where the tools' sign-in popup lands (@synthigy/tooling)
    [:get "/synthigy-callback.html"] {:status 200
                                      :headers {"Content-Type" "text/html; charset=utf-8"}
                                      :body (slurp (shared-asset "synthigy-callback.html"))}
    [:get "/tools-rail.js"]  (serve-js "tools-rail.js")
    [:get "/chrome.js"]      (serve-js "chrome.js")
    [:get "/theme.css"]      {:status 200
                              :headers {"Content-Type" "text/css; charset=utf-8" "Cache-Control" "no-store"}
                              :body (slurp (shared-asset "theme.css"))}
    [:get "/scenario.js"]    (serve-js "scenario.js")
    [:get "/tour.js"]        (serve-js "tour.js")
    [:get "/tour.json"]      {:status 200
                              :headers {"Content-Type" "application/json"
                                        "Cache-Control" "no-store"}
                              :body (slurp (io/file (.getParentFile (io/file *file*)) ".." "tour.json"))}
    [:get "/stream"]      (stream req user active)
    ;; /history runs as the app's client, so the BFF checks first that this
    ;; user may read the message at all
    [:get "/history"]     (let [msg (get q "msg")]
                            (sse-response (patch-elements (if (and user (readable-message user msg))
                                                            (history-panel user msg)
                                                            [:div#panel]))))
    [:get "/clear-panel"] (sse-response (patch-elements [:div#panel]))
    [:get "/clear-toast"] (sse-response (patch-elements (toast nil)))
    ;; edit: server round-trip avoids escaping content into client JS — load
    ;; the current text into the edit signals (RLS-scoped fetch).
    [:get "/edit-form"]   (let [xid (get q "msg")
                                m (readable-message user xid)]
                            (sse-response (patch-signals {:editId xid :editText (or (:content m) "")})))
    ;; Writes just hit the DB, AS the user. Every open tab refreshes itself
    ;; through its own watch-queries; the response carries only the
    ;; engine's answer (toast) and resets the inputs.
    [:post "/send"]       (let [s (signals req)]
                            (answer-and-reset #(send-message! user active (:content s)) nil {:content ""}))
    [:post "/edit"]       (let [s (signals req)]
                            (answer-and-reset #(edit-message! user (:editId s) (:editText s)) "Edited."
                                              {:editId "" :editText ""}))
    [:post "/delete"]     (sse-response (patch-elements (engine-answer #(delete-message! user (get q "msg")) "Deleted — recoverable from /history.")))
    [:post "/member/add"] (let [s (signals req)]
                            (answer-and-reset #(add-member! user (get q "room") (:newMember s)) "Member added."
                                              {:newMember ""}))
    [:post "/member/remove"] (sse-response (patch-elements (engine-answer #(remove-member! user (get q "room") (get q "member")) "Member removed.")))
    [:post "/room/open"]  (let [s (signals req)]
                            (answer-and-reset #(open-room! user (:roomName s) (:roomDescription s))
                                              (str "Room " (str/trim (str (:roomName s))) " opened — you administer it.")
                                              {:roomName "" :roomDescription "" :opening false}))
    ;; `case` matches exact values only, so the prefix routes land here.
    (cond
      (and (= :get request-method) (str/starts-with? uri "/vendor/tooling/"))
      (serve-vendor uri)

      (and (= :get request-method) (str/starts-with? uri "/xsql/"))
      (serve-xsql uri)

      :else {:status 404 :body "not found"})))

(defn handler [{:keys [uri query-string] :as req}]
  (let [q (let [q  (qp query-string)
                ds (some-> (get q "datastar") (#(try (json/read-str %) (catch Exception _ nil))))]
            (merge (into {} (remove (comp nil? val)) {"user" (:user ds) "room" (:room ds)}) q))
        ;; only a cast member acts — never a typo, never the client itself
        user (let [u (get q "user")] (when (contains? @people u) u))
        active (let [r (get q "room")] (if (and r (re-matches xid-pattern r)) r "all"))]
    (cond
      (and (nil? user) (= "/stream" uri))
      (sse-response (patch-signals {:loading false})
                    "event: datastar-patch-elements\ndata: mode append\ndata: selector body\ndata: elements <script>location.href='/'</script>\n\n")

      (and (nil? user) (user-routes uri))
      {:status 400 :headers {"Content-Type" "text/plain; charset=utf-8"} :body "unknown user"}

      :else (route req q user active))))

(defonce server (atom nil))
(defn -main []
  (when @server (@server))
  (let [port (parse-long (env "PORT" "5177"))]
    (reset! server (http/run-server #'handler {:port port}))
    (println (str "Synthigy Chat BFF → http://localhost:" port
                  " (per-tab watch-queries; all DB)"))))

;; Auto-run only when executed as a script (`bb main.clj`). When loaded in an
;; nREPL (load-file), this is skipped — call (-main) yourself; the nREPL keeps
;; the process alive, so no blocking @(promise) is needed.
;; Script mode also opens an nREPL (:1667) so a running BFF can be inspected
;; live — e.g. the watch multiplexer: (:watches @(:mux synthigy.client/*client*)).
(when (= *file* (System/getProperty "babashka.file"))
  (-main)
  ((requiring-resolve 'babashka.nrepl.server/start-server!) {:host "127.0.0.1" :port 1667})
  (spit ".nrepl-port" "1667")
  @(promise))
