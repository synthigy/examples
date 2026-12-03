"""Cold start for the App image: a bare engine gets the Music model and the
albums before the server starts, so the App never needs an operator.

Does nothing when albums are already there. Run by the Dockerfile's CMD; by
hand it is `python cold_start.py` with the usual SYNTHIGY_* variables.
"""

import os

import synthigy

import seed

EXPORT = os.path.join(seed.HERE, "..", "..", "datasets", "music", "Music Demo@0.1.3.json")
BATCH = 200


def main():
    synthigy.connect(seed.ENDPOINT,
                     client_id=os.environ["SYNTHIGY_CLIENT_ID"],
                     client_secret=os.environ["SYNTHIGY_CLIENT_SECRET"])
    try:
        if synthigy.search("music_album", {"_limit": 1}, {"xid": None}):
            print("music: model and albums already there")
            return
    except synthigy.SynthigyError:
        with open(EXPORT, encoding="utf-8") as f:
            synthigy.deploy(f.read())
        print("music: deployed", os.path.basename(EXPORT))

    artists, genres, albums, source = seed._load()
    synthigy.sync("music_artist", artists)
    synthigy.sync("music_genre", genres)
    # one list per request: each is one transaction, far fewer round trips than one per album
    for i in range(0, len(albums), BATCH):
        synthigy.sync("music_album", albums[i:i + BATCH])
    print(f"music: seeded {len(albums)} albums from {source}")


if __name__ == "__main__":
    try:
        main()
    finally:
        synthigy.disconnect()
