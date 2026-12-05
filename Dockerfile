FROM node:20-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY prisma ./prisma
ARG CACHEBUST=22
RUN npm install --ignore-scripts && \
    npx prisma generate --schema=prisma/schema.prisma && \
    npx prisma generate --schema=prisma/schema-store.prisma
COPY src ./src
COPY tsconfig.json ./
RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app
# Múi giờ VN cho mọi phép tính "hôm nay"/đầu tháng (new Date(y,m,d) dùng TZ server;
# thiếu dòng này Cloud Run chạy UTC → ngày bắt đầu lúc 7h sáng VN)
# ffmpeg (05/12/2026): máy chủ tự tua video Shopee quá 60 giây cho vừa 59 giây (src/lib/tuCatVideo.ts) — gói
# Alpine có libx264 + aac + atempo; máy tua tự kiểm trước khi đụng video thật, thiếu thì đứng yên.
RUN apk add --no-cache tzdata ffmpeg
ENV TZ=Asia/Ho_Chi_Minh
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm install --omit=dev --ignore-scripts
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=builder /app/node_modules/prisma ./node_modules/prisma
COPY --from=builder /app/src/generated ./src/generated
COPY --from=builder /app/dist ./dist
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "dist/index.js"]
