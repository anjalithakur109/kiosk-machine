import React, { useState, useEffect } from 'react';
import './Carousel.css';

const Carousel = ({ slides, interval = 5000 }) => {
    const [currentIndex, setCurrentIndex] = useState(0);

    useEffect(() => {
        const timer = setInterval(() => {
            setCurrentIndex((prevIndex) => (prevIndex + 1) % slides.length);
        }, interval);

        return () => clearInterval(timer);
    }, [slides.length, interval]);

    return (
        <div className="carousel-container">
            {slides.map((slide, index) => {
                const isImage3 = slide.image && slide.image.includes('image3.png');
                return (
                    <div
                        key={index}
                        className={`carousel-slide ${index === currentIndex ? 'active' : ''} ${isImage3 ? 'image3-slide' : ''}`}
                        style={{ backgroundImage: `url(${slide.image})` }}
                    >
                        <div className="carousel-overlay">
                            <h2 className="carousel-text">
                                {slide.text.split('\n').map((line, i) => (
                                    <div
                                        key={i}
                                        className={line.toLowerCase().includes('apply now') ? 'carousel-cta' : ''}
                                    >
                                        {line}
                                    </div>
                                ))}
                            </h2>
                        </div>
                    </div>
                );
            })}
            {/* Logo Overlay */}
            <img
                src={process.env.PUBLIC_URL + '/fintech_cloud_logo.jpeg'}
                alt="Fintech Cloud Logo"
                className="carousel-logo"
            />
        </div>
    );
};

export default Carousel;
