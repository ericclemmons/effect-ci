/** Never forward execution or Access credentials to a URL supplied by another origin. */
export const remoteOrigin = (origin: string): string => {
  const url = new URL(origin)
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error("Remote service must use HTTPS (HTTP is allowed only for local development)")
  }
  return url.href.replace(/\/$/, "")
}
