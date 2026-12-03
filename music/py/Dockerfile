FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
# Staged into the context by the manifest's buildCommand (scripts/stage-app-assets.sh):
# serve.py resolves shared/, the domain's tour.json + xsql/ and brand/ as ../..
# of /app, which inside the container is the filesystem root.
COPY .appstage/shared /shared
COPY .appstage/tour.json /tour.json
COPY .appstage/xsql /xsql
COPY .appstage/brand /brand
# cold_start.py deploys the model and seeds from /datasets/music on a bare engine
COPY .appstage/datasets /datasets
EXPOSE 8080
CMD ["sh", "-c", "python cold_start.py && exec uvicorn serve:app --host 0.0.0.0 --port ${PORT:-8080}"]
