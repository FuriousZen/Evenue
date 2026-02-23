# Use a small LTS Node image
FROM node:20-alpine

# Create app directory
WORKDIR /app

# Copy package files first (better caching)
COPY package*.json ./

# Install deps
RUN npm ci --omit=dev

# Copy the rest of the source
COPY . .

# Expose API port
EXPOSE 3000

# Run the server
CMD ["node", "server.js"]