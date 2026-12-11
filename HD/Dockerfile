FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 HD_HOST=0.0.0.0 HD_DATA=/data
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && groupadd --gid 10001 hd \
    && useradd --uid 10001 --gid hd --no-create-home hd \
    && install -d -o hd -g hd /data
COPY app.py convert.py ./
COPY templates/ templates/
COPY static/ static/
USER hd
EXPOSE 8080
CMD ["python", "app.py"]
