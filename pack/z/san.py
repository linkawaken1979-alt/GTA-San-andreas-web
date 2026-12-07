from concurrent.futures import ThreadPoolExecutor
import os
import requests

# Configuration
BASE_URL = "https://san.quenq.com/pack/z"
START_NUM = 0
END_NUM = 3224
MAX_WORKERS = 10  # Number of simultaneous downloads

# Get the exact directory where this Python script is saved
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))


def download_file(index):
    filename = f"{index}.bin"
    url = f"{BASE_URL}/{filename}"
    filepath = os.path.join(SCRIPT_DIR, filename)

    # Skip if already downloaded and non-empty
    if os.path.exists(filepath) and os.path.getsize(filepath) > 0:
        return f"Skipped: {filename} (already exists)"

    try:
        with requests.get(url, stream=True, timeout=15) as response:
            if response.status_code == 200:
                temp_path = f"{filepath}.part"
                with open(temp_path, "wb") as f:
                    for chunk in response.iter_content(chunk_size=65536):
                        if chunk:
                            f.write(chunk)
                os.replace(temp_path, filepath)
                return f"Success: {filename}"
            else:
                return f"Failed: {filename} (Status Code: {response.status_code})"
    except requests.RequestException as e:
        temp_path = f"{filepath}.part"
        if os.path.exists(temp_path):
            os.remove(temp_path)
        return f"Error: {filename} ({e})"


def main():
    print(f"Downloading {START_NUM}.bin to {END_NUM}.bin into: {SCRIPT_DIR}")

    indices = range(START_NUM, END_NUM + 1)

    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
        for result in executor.map(download_file, indices):
            print(result)

    print("Download process completed!")


if __name__ == "__main__":
    main()