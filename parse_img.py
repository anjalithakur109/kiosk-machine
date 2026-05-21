import sys
try:
    from PIL import Image
    import pytesseract
    print(pytesseract.image_to_string(Image.open(sys.argv[1])))
except Exception as e:
    print(f"Error: {e}")
